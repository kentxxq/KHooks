import { COPYFILE_EXCL } from 'node:constants'
import { copyFile, lstat, mkdir, readdir, rm, rmdir } from 'node:fs/promises'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

async function inspect(path: string) {
  try {
    const info = await lstat(path, { bigint: true })
    if (!info.isFile() && !info.isDirectory()) throw new Error('仅支持普通文件和目录：' + path)
    return info
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return
    throw error
  }
}

function includesPath(parent: string, child: string): boolean {
  const rest = relative(parent, child)
  return !rest || (!isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep))
}

async function checkParents(path: string): Promise<void> {
  let parent = dirname(path)
  for (;;) {
    const info = await inspect(parent)
    if (info && !info.isDirectory()) throw new Error('上级路径不是目录：' + parent)
    const next = dirname(parent)
    if (next === parent) return
    parent = next
  }
}

type TreeEntry = { path: string; isDirectory: boolean }

async function readTree(root: string, isDirectory: boolean, signal: AbortSignal): Promise<TreeEntry[]> {
  const entries: TreeEntry[] = [{ path: '', isDirectory }]
  for (const entry of entries) {
    signal.throwIfAborted()
    if (!entry.isDirectory) continue
    for (const name of await readdir(join(root, entry.path))) {
      signal.throwIfAborted()
      const path = join(entry.path, name)
      const info = await inspect(join(root, path))
      if (!info) throw new Error('扫描期间路径已消失：' + join(root, path))
      entries.push({ path, isDirectory: info.isDirectory() })
    }
  }
  return entries
}

export async function copyLocalPath(
  sourcePath: string,
  destinationPath: string,
  options: { overwrite: boolean; mirror: boolean },
  signal: AbortSignal
): Promise<{ source: string; destination: string; isDirectory: boolean }> {
  const source = resolve(sourcePath)
  const destination = resolve(destinationPath)
  const { mirror } = options
  const overwrite = mirror || options.overwrite
  if (includesPath(source, destination) || includesPath(destination, source))
    throw new Error('源路径与目标路径不能相同或互相包含')
  if (mirror && destination === parse(destination).root) throw new Error('文件系统根目录不能作为镜像目标')

  signal.throwIfAborted()
  await checkParents(source)
  await checkParents(destination)
  const origin = await inspect(source)
  if (!origin) throw new Error('复制源不存在')
  const isDirectory = origin.isDirectory()
  if (mirror && !isDirectory) throw new Error('完整镜像需要目录作为复制源')

  const sourceEntries = await readTree(source, isDirectory, signal)
  const targetInfo = await inspect(destination)
  const targetEntries = mirror && targetInfo ? await readTree(destination, targetInfo.isDirectory(), signal) : []
  if (!mirror) {
    for (const entry of sourceEntries) {
      signal.throwIfAborted()
      const target = join(destination, entry.path)
      const existing = await inspect(target)
      if (existing && existing.isDirectory() !== entry.isDirectory) throw new Error('目标路径类型冲突：' + target)
    }
  }

  await mkdir(dirname(destination), { recursive: true })
  for (const entry of sourceEntries) {
    signal.throwIfAborted()
    const from = join(source, entry.path)
    const to = join(destination, entry.path)
    const current = await inspect(from)
    if (!current || current.isDirectory() !== entry.isDirectory) throw new Error('复制期间源路径已变化：' + from)
    const existing = await inspect(to)
    if (existing && existing.isDirectory() !== entry.isDirectory) {
      if (!mirror) throw new Error('目标路径类型冲突：' + to)
      await rm(to, { recursive: existing.isDirectory() })
    }
    if (entry.isDirectory) {
      await mkdir(to, { recursive: true })
    } else if (overwrite || !existing) {
      try {
        await copyFile(from, to, overwrite ? 0 : COPYFILE_EXCL)
      } catch (error) {
        if (overwrite || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        if (!(await inspect(to))?.isFile()) throw error
      }
    }
  }

  const pathKey = (path: string) => (process.platform === 'win32' ? path.toLowerCase() : path)
  const sourcePaths = new Set(sourceEntries.map(({ path }) => pathKey(path)))
  for (const entry of targetEntries.reverse()) {
    if (sourcePaths.has(pathKey(entry.path))) continue
    signal.throwIfAborted()
    const currentRoot = await inspect(source)
    if (!currentRoot?.isDirectory() || currentRoot.dev !== origin.dev || currentRoot.ino !== origin.ino)
      throw new Error('镜像清理期间源目录已变化')
    if (await inspect(join(source, entry.path))) continue

    const to = join(destination, entry.path)
    const existing = await inspect(to)
    if (!existing) continue
    if (existing.isDirectory() !== entry.isDirectory) throw new Error('镜像清理期间目标路径已变化：' + to)
    if (entry.isDirectory) await rmdir(to)
    else await rm(to)
  }

  return { source, destination, isDirectory }
}
