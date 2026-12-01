import { watch, type FSWatcher } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { basename, dirname, join, normalize, relative, sep } from 'node:path'
import type { FileChange, FileWatchOutput, FlowNode } from '../shared/workflow'

type Node = Extract<FlowNode, { type: 'fileWatch' }>
type Entry = Pick<FileChange, 'isDirectory' | 'size' | 'modifiedAt'> & { identity: string; stamp: string }
type Subscription = { path: string; identity: string; watcher: FSWatcher }

async function entry(path: string): Promise<Entry | undefined> {
  try {
    const info = await lstat(path, { bigint: true })
    if (!info.isDirectory() && !info.isFile()) return
    return {
      identity: [info.dev, info.ino, info.birthtimeNs].join(':'),
      stamp: [info.size, info.mtimeNs, info.ctimeNs].join(':'),
      isDirectory: info.isDirectory(),
      size: info.isFile() ? Number(info.size) : null,
      modifiedAt: info.mtime.toISOString()
    }
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return
    throw error
  }
}

export function watchFiles(
  node: Node,
  signal: AbortSignal,
  submit: (output: FileWatchOutput) => void,
  report: (message: string) => void
): void {
  const path = normalize(node.path)
  const recursive = node.target === 'directory' && node.recursive === true
  let previous: Map<string, Entry> | undefined
  let parent: Subscription | undefined
  let contents: Subscription | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let retries = 0
  let reading = false
  let batch: { quiet: number; limit: number } | undefined
  let lastError = ''

  function schedule(): void {
    clearTimeout(timer)
    if (signal.aborted || reading || !batch) return
    timer = setTimeout(() => void scan(), Math.max(0, Math.min(batch.quiet, batch.limit) - Date.now()))
  }

  function notify(): void {
    if (signal.aborted) return
    const now = Date.now()
    batch = { quiet: now + 300, limit: batch?.limit ?? now + 5000 }
    schedule()
  }

  function recover(error: unknown): void {
    if (signal.aborted) return
    const message = error instanceof Error ? error.message : String(error)
    if (message !== lastError) report('文件监听失败：' + message)
    lastError = message
    if (!retry && retries < 5) {
      retry = setTimeout(
        () => {
          retry = undefined
          notify()
        },
        1000 * 2 ** retries++
      )
    }
  }

  function follow(kind: 'parent' | 'contents', target: string | undefined, info: Entry | undefined): void {
    const current = kind === 'parent' ? parent : contents
    if (current && current.path === target && current.identity === info?.identity) return
    current?.watcher.close()
    if (kind === 'parent') parent = undefined
    else contents = undefined
    if (!target || !info || signal.aborted) return

    const nextPart = relative(target, path).split(sep)[0]
    const sameName = (name: string) =>
      process.platform === 'win32' ? name.toLowerCase() === nextPart.toLowerCase() : name === nextPart
    const watcher = watch(target, { recursive: kind === 'contents' && recursive }, (_, name) => {
      if (kind === 'contents' || !name || sameName(name)) notify()
    })
    const subscription = { path: target, identity: info.identity, watcher }
    if (kind === 'parent') parent = subscription
    else contents = subscription
    watcher.on('error', (error) => {
      if ((kind === 'parent' ? parent : contents) !== subscription) return
      watcher.close()
      if (kind === 'parent') parent = undefined
      else contents = undefined
      recover(error)
    })
  }

  async function bindParent(): Promise<void> {
    let candidate = dirname(path)
    if (candidate === path) return
    for (;;) {
      const info = await entry(candidate)
      if (info?.isDirectory) {
        follow('parent', candidate, info)
        return
      }
      const ancestor = dirname(candidate)
      if (ancestor === candidate) break
      candidate = ancestor
    }
    follow('parent', undefined, undefined)
    throw new Error('找不到可监听的父目录')
  }

  async function snapshot(root: Entry | undefined): Promise<Map<string, Entry>> {
    const entries = new Map<string, Entry>()
    if (node.target === 'file') {
      if (root && !root.isDirectory) entries.set(path, root)
      return entries
    }
    if (!root?.isDirectory) return entries

    const directories = [path]
    while (directories.length) {
      signal.throwIfAborted()
      const directory = directories.pop()!
      let names: string[]
      try {
        names = await readdir(directory)
      } catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) continue
        throw error
      }
      for (const name of names) {
        signal.throwIfAborted()
        const child = join(directory, name)
        const info = await entry(child)
        if (!info) continue
        entries.set(child, info)
        if (recursive && info.isDirectory) directories.push(child)
      }
    }
    return entries
  }

  async function scan(): Promise<void> {
    if (signal.aborted || reading) return
    reading = true
    batch = undefined
    try {
      await bindParent()
      const root = await entry(path)
      follow('contents', node.target === 'directory' && root?.isDirectory ? path : undefined, root)
      if (dirname(path) === path && !contents) throw new Error('找不到可监听的根目录')
      const current = await snapshot(root)
      if (signal.aborted) return

      if ((parent || dirname(path) === path) && (node.target !== 'directory' || !root?.isDirectory || contents)) {
        clearTimeout(retry)
        retry = undefined
        retries = 0
        lastError = ''
      }
      const old = previous
      previous = current
      if (!old) return

      const changes: FileChange[] = []
      function add(event: FileChange['event'], filePath: string, info: Entry): void {
        if (!node.events.includes(event)) return
        const name = basename(filePath)
        const { isDirectory, size, modifiedAt } = info
        changes.push({
          event,
          path: filePath,
          relativePath: node.target === 'file' ? name : relative(path, filePath),
          name,
          isDirectory,
          size,
          modifiedAt
        })
      }

      for (const [filePath, info] of old) {
        if (!current.has(filePath)) add('removed', filePath, info)
      }
      for (const [filePath, info] of current) {
        const before = old.get(filePath)
        if (!before) add('added', filePath, info)
        else if (
          before.identity !== info.identity ||
          before.stamp !== info.stamp ||
          before.isDirectory !== info.isDirectory
        )
          add('changed', filePath, info)
      }
      if (changes.length) submit({ watchPath: path, detectedAt: new Date().toISOString(), changes })
    } catch (error) {
      recover(error)
    } finally {
      reading = false
      schedule()
    }
  }

  if (signal.aborted) return
  signal.addEventListener(
    'abort',
    () => {
      parent?.watcher.close()
      contents?.watcher.close()
      clearTimeout(timer)
      clearTimeout(retry)
    },
    { once: true }
  )
  void scan()
}
