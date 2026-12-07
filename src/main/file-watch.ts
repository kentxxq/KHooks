import { watch, type FSWatcher } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { basename, dirname, join, normalize, relative, sep } from 'node:path'
import type { FileChange, FileWatchOutput, FlowNode } from '../shared/workflow'
import { errorMessage, isMissing } from './utils'

type Node = Extract<FlowNode, { type: 'fileWatch' }>
type Entry = Pick<FileChange, 'isDirectory' | 'size' | 'modifiedAt'> & { identity: string; stamp: string }
type Subscription = { path: string; identity: string; watcher: FSWatcher }

async function entry(targetPath: string): Promise<Entry | undefined> {
  try {
    const info = await lstat(targetPath, { bigint: true })
    if (!info.isDirectory() && !info.isFile()) return
    return {
      identity: `${info.dev}:${info.ino}:${info.birthtimeNs}`,
      stamp: `${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
      isDirectory: info.isDirectory(),
      size: info.isFile() ? Number(info.size) : null,
      modifiedAt: info.mtime.toISOString()
    }
  } catch (error) {
    if (isMissing(error)) return
    throw error
  }
}

export function watchFiles(
  node: Node,
  signal: AbortSignal,
  submit: (output: FileWatchOutput) => void,
  report: (msg: string) => void
): void {
  const path = normalize(node.path)
  const recursive = node.target === 'directory' && node.recursive === true
  const subs: Record<'parent' | 'contents', Subscription | undefined> = { parent: undefined, contents: undefined }
  let previous: Map<string, Entry> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let retries = 0
  let reading = false
  let batch: { quiet: number; limit: number } | undefined
  let lastError = ''

  const schedule = () => {
    clearTimeout(timer)
    if (!signal.aborted && !reading && batch)
      timer = setTimeout(() => void scan(), Math.max(0, Math.min(batch.quiet, batch.limit) - Date.now()))
  }
  const notify = () => {
    if (signal.aborted) return
    const now = Date.now()
    batch = { quiet: now + 300, limit: batch?.limit ?? now + 5000 }
    schedule()
  }
  const recover = (error: unknown) => {
    if (signal.aborted) return
    const msg = errorMessage(error)
    if (msg !== lastError) report(`文件监听失败：${msg}`)
    lastError = msg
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
    const current = subs[kind]
    if (current && current.path === target && current.identity === info?.identity) return
    current?.watcher.close()
    subs[kind] = undefined
    if (!target || !info || signal.aborted) return
    const nextPart = relative(target, path).split(sep)[0]
    const sameName = (name: string) =>
      process.platform === 'win32' ? name.toLowerCase() === nextPart.toLowerCase() : name === nextPart
    const watcher = watch(target, { recursive: kind === 'contents' && recursive }, (_, name) => {
      if (kind === 'contents' || !name || sameName(name)) notify()
    })
    const sub = (subs[kind] = { path: target, identity: info.identity, watcher })
    watcher.on('error', (error) => {
      if (subs[kind] !== sub) return
      watcher.close()
      subs[kind] = undefined
      recover(error)
    })
  }

  async function bindParent(): Promise<void> {
    for (
      let candidate = dirname(path), next = dirname(candidate);
      candidate !== path;
      candidate = next, next = dirname(candidate)
    ) {
      const info = await entry(candidate)
      if (info?.isDirectory) return follow('parent', candidate, info)
      if (next === candidate) {
        follow('parent', undefined, undefined)
        throw new Error('找不到可监听的父目录')
      }
    }
  }

  async function snapshot(root: Entry | undefined): Promise<Map<string, Entry>> {
    const entries = new Map<string, Entry>()
    if (node.target === 'file') {
      if (root && !root.isDirectory) entries.set(path, root)
      return entries
    }
    if (!root?.isDirectory) return entries
    const dirs = [path]
    while (dirs.length) {
      signal.throwIfAborted()
      let names: string[]
      const dir = dirs.pop()!
      try {
        names = await readdir(dir)
      } catch (error) {
        if (isMissing(error)) continue
        throw error
      }
      for (const name of names) {
        signal.throwIfAborted()
        const child = join(dir, name)
        const info = await entry(child)
        if (!info) continue
        entries.set(child, info)
        if (recursive && info.isDirectory) dirs.push(child)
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
      if (dirname(path) === path && !subs.contents) throw new Error('找不到可监听的根目录')
      const current = await snapshot(root)
      if (signal.aborted) return
      if (
        (subs.parent || dirname(path) === path) &&
        (node.target !== 'directory' || !root?.isDirectory || subs.contents)
      ) {
        clearTimeout(retry)
        retry = undefined
        retries = 0
        lastError = ''
      }
      const old = previous
      previous = current
      if (!old) return
      const changes: FileChange[] = []
      const add = (event: FileChange['event'], filePath: string, info: Entry) => {
        if (!node.events.includes(event)) return
        const name = basename(filePath)
        changes.push({
          event,
          path: filePath,
          relativePath: node.target === 'file' ? name : relative(path, filePath),
          name,
          isDirectory: info.isDirectory,
          size: info.size,
          modifiedAt: info.modifiedAt
        })
      }
      for (const [filePath, info] of old) if (!current.has(filePath)) add('removed', filePath, info)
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
      subs.parent?.watcher.close()
      subs.contents?.watcher.close()
      clearTimeout(timer)
      clearTimeout(retry)
    },
    { once: true }
  )
  void scan()
}
