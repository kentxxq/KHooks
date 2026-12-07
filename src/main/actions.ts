import { COPYFILE_EXCL } from 'node:constants'
import { copyFile, lstat, mkdir, open, readdir, rm, rmdir, stat } from 'node:fs/promises'
import { isIPv4 } from 'node:net'
import { dirname, isAbsolute, join, normalize, parse, relative, resolve, sep } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import writeFileAtomic from 'write-file-atomic'
import type { RunStep } from '../shared/ipc'
import {
  evaluate,
  parseHttpUrl,
  readField,
  renderExpression,
  renderJson,
  renderTemplate,
  type FlowNode
} from '../shared/workflow'
import { fetchData, runLlm, type AiOptions, type Fetch } from './network'
import { isMissing, queryJsonPath, toHeaders } from './utils'

type Action = Extract<
  FlowNode,
  {
    type:
      | 'condition'
      | 'http'
      | 'output'
      | 'extract'
      | 'vote'
      | 'data'
      | 'notification'
      | 'fileRead'
      | 'fileWrite'
      | 'fileCopy'
      | 'llm'
      | 'delay'
  }
>
type Outputs = Record<string, unknown>

const localPath = (template: string, outputs: Outputs): string => {
  const target = renderTemplate(template.trim(), outputs)
  if (!isAbsolute(target) || /^\\\\[?.]\\/.test(target)) throw new Error('文件路径无效')
  return normalize(target)
}

function convert(value: unknown, mode: 'keep' | 'text' | 'number' | 'boolean'): unknown {
  if (mode === 'keep') return value
  if (mode === 'text') return typeof value === 'string' ? value : JSON.stringify(value)
  if (mode === 'number') {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'boolean') return Number(value)
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value)
    throw new Error('无法转换为数字')
  }
  if (typeof value === 'boolean') return value
  if (value === 1 || value === '1' || value === 'true') return true
  if (value === 0 || value === '0' || value === 'false') return false
  throw new Error('无法转换为布尔值')
}

async function readLocalFile(path: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  if (!(await stat(path)).isFile()) throw new Error('请选择普通文件')
  const file = await open(path, 'r')
  try {
    if (!(await file.stat()).isFile()) throw new Error('请选择普通文件')
    return await file.readFile({ encoding: 'utf8', signal })
  } finally {
    await file.close()
  }
}

async function inspect(path: string) {
  try {
    const info = await lstat(path, { bigint: true })
    if (!info.isFile() && !info.isDirectory()) throw new Error(`仅支持普通文件和目录：${path}`)
    return info
  } catch (error) {
    if (isMissing(error)) return
    throw error
  }
}

async function checkParents(path: string): Promise<void> {
  for (let parent = dirname(path), next = dirname(parent); ; parent = next, next = dirname(parent)) {
    const info = await inspect(parent)
    if (info && !info.isDirectory()) throw new Error(`上级路径不是目录：${parent}`)
    if (next === parent) return
  }
}

async function readTree(root: string, isDirectory: boolean, signal: AbortSignal) {
  const entries = [{ path: '', isDirectory }]
  for (const entry of entries) {
    signal.throwIfAborted()
    if (!entry.isDirectory) continue
    for (const name of await readdir(join(root, entry.path))) {
      signal.throwIfAborted()
      const child = join(entry.path, name)
      const info = await inspect(join(root, child))
      if (!info) throw new Error(`扫描期间路径已消失：${join(root, child)}`)
      entries.push({ path: child, isDirectory: info.isDirectory() })
    }
  }
  return entries
}

async function copyLocalPath(
  sourcePath: string,
  destinationPath: string,
  options: { overwrite: boolean; mirror: boolean },
  signal: AbortSignal
) {
  const source = resolve(sourcePath)
  const destination = resolve(destinationPath)
  const { mirror } = options
  const overwrite = mirror || options.overwrite
  const includes = (a: string, b: string) => {
    const rest = relative(a, b)
    return !rest || (!isAbsolute(rest) && rest !== '..' && !rest.startsWith(`..${sep}`))
  }
  if (includes(source, destination) || includes(destination, source))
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
      if (existing && existing.isDirectory() !== entry.isDirectory) throw new Error(`目标路径类型冲突：${target}`)
    }
  }
  await mkdir(dirname(destination), { recursive: true })
  for (const entry of sourceEntries) {
    signal.throwIfAborted()
    const from = join(source, entry.path)
    const to = join(destination, entry.path)
    const current = await inspect(from)
    if (!current || current.isDirectory() !== entry.isDirectory) throw new Error(`复制期间源路径已变化：${from}`)
    const existing = await inspect(to)
    if (existing && existing.isDirectory() !== entry.isDirectory) {
      if (!mirror) throw new Error(`目标路径类型冲突：${to}`)
      await rm(to, { recursive: existing.isDirectory() })
    }
    if (entry.isDirectory) await mkdir(to, { recursive: true })
    else if (overwrite || !existing) {
      try {
        await copyFile(from, to, overwrite ? 0 : COPYFILE_EXCL)
      } catch (error) {
        if (overwrite || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        if (!(await inspect(to))?.isFile()) throw error
      }
    }
  }
  const pathKey = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)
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
    if (existing.isDirectory() !== entry.isDirectory) throw new Error(`镜像清理期间目标路径已变化：${to}`)
    await (entry.isDirectory ? rmdir(to) : rm(to))
  }
  return { source, destination, isDirectory }
}

const parseJsonOrThrow = (value: string, message: string): unknown => {
  try {
    return JSON.parse(value)
  } catch {
    throw new Error(message)
  }
}

export async function executeAction(
  node: Action,
  outputs: Outputs,
  signal: AbortSignal,
  services: { fetcher: Fetch; ai: () => AiOptions; notify: (title: string, body: string) => void },
  trace: Pick<RunStep, 'details' | 'notification'>
): Promise<unknown> {
  switch (node.type) {
    case 'condition': {
      const matches = (rule: Parameters<typeof evaluate>[0]) => evaluate(rule, readField(outputs, rule.field))
      const rules = node.group?.rules ?? [node]
      return { matched: node.group?.match === 'any' ? rules.some(matches) : rules.every(matches) }
    }
    case 'http': {
      const details: NonNullable<RunStep['details']> = (trace.details = { method: node.method })
      let url: URL
      try {
        url = parseHttpUrl(renderTemplate(node.url, outputs))
      } catch {
        throw new Error('HTTP 请求地址无效')
      }
      details.host = url.host
      let headers: Headers
      try {
        headers = toHeaders(node.headers, (v) => renderTemplate(v, outputs))
      } catch {
        throw new Error('HTTP 请求头无效')
      }
      let body: string | undefined
      if (node.body && node.method !== 'GET' && node.method !== 'HEAD') {
        body = JSON.stringify(renderJson(JSON.parse(node.body), outputs))
        if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
      }
      return fetchData(
        services.fetcher,
        url,
        { method: node.method, headers, body, cache: node.noStore ? 'no-store' : undefined },
        signal,
        {
          timeoutMs: node.timeoutMs,
          onStatus: (status) => {
            details.status = status
          }
        }
      )
    }
    case 'output':
      return Object.fromEntries(
        Object.entries(node.fields).map(([key, value]) => [key, renderExpression(value, outputs)])
      )
    case 'extract': {
      let value = renderExpression(node.value, outputs)
      const mode = renderTemplate(node.mode, outputs)
      const selector = renderTemplate(node.selector, outputs)
      if (mode === 'json') {
        if (!selector.startsWith('$')) throw new Error('JSONPath 必须以 $ 开头')
        if (typeof value === 'string') value = parseJsonOrThrow(value, '输入不是有效 JSON，或 JSONPath 无法解析')
        try {
          value = queryJsonPath(value, selector)
        } catch (error) {
          if (error instanceof Error && error.message === 'JSONPath 必须匹配一个值') throw error
          throw new Error('输入不是有效 JSON，或 JSONPath 无法解析')
        }
      } else if (mode === 'text') {
        if (typeof value !== 'string') throw new Error('提取需要文本')
        value = selector ? new RegExp(selector).exec(value.trim())?.[1] : value.trim()
        if (value === undefined) throw new Error('文本未匹配到捕获组')
      } else throw new Error('提取模式无效')
      if (node.check === 'ipv4') {
        if (typeof value !== 'string' || !isIPv4(value.trim())) throw new Error('未提取到有效 IPv4')
        value = value.trim()
      }
      return { value }
    }
    case 'vote': {
      const items = renderExpression(node.items, outputs)
      if (!Array.isArray(items)) throw new Error('计票需要数组')
      return tallyVotes(
        items.map((item, index) => ({
          index,
          item,
          value: node.field ? readField({ item }, `item.${node.field}`) : item
        }))
      )
    }
    case 'data':
      return {
        value: node.mapping
          ? Object.fromEntries(
              node.mapping.map((f) => [f.key.trim(), convert(renderJson(f.value, outputs), f.convert)])
            )
          : renderJson(JSON.parse(node.value), outputs)
      }
    case 'notification': {
      delete trace.notification
      const title = renderTemplate(node.title, outputs)
      if (!title.trim()) throw new Error('通知标题为空')
      const body = renderTemplate(node.body, outputs)
      trace.notification = { title, body }
      services.notify(title, body)
      return { sent: true }
    }
    case 'fileRead':
    case 'fileWrite': {
      const details: NonNullable<RunStep['details']> = (trace.details = { format: node.format })
      const path = localPath(node.path, outputs)
      details.path = path
      if (node.type === 'fileRead') {
        const content = await readLocalFile(path, signal)
        return {
          path,
          content:
            node.format === 'json'
              ? parseJsonOrThrow(content.replace(/^\uFEFF/, ''), '文件内容不是有效的 JSON')
              : content
        }
      }
      const value =
        node.format === 'json'
          ? JSON.stringify(renderJson(parseJsonOrThrow(node.content, '文件内容不是有效的 JSON'), outputs))
          : renderTemplate(node.content, outputs)
      signal.throwIfAborted()
      try {
        await writeFileAtomic(path, value, { encoding: 'utf8' })
      } catch {
        throw new Error('无法写入文件')
      }
      return { path, bytes: Buffer.byteLength(value) }
    }
    case 'fileCopy': {
      const source = localPath(node.source, outputs)
      const destination = localPath(node.destination, outputs)
      trace.details = { source, destination }
      return copyLocalPath(source, destination, node, signal)
    }
    case 'llm': {
      const details: NonNullable<RunStep['details']> = (trace.details = { format: node.format })
      const prompt = renderTemplate(node.prompt, outputs)
      if (!prompt.trim()) throw new Error('用户提示为空')
      const ai = services.ai()
      details.model = ai.model
      return {
        value: await runLlm(ai, renderTemplate(node.system, outputs), prompt, node.format, services.fetcher, signal)
      }
    }
    case 'delay': {
      await wait(node.seconds * 1000, undefined, { signal })
      return { seconds: node.seconds }
    }
  }
}

export function tallyVotes(rows: { index: number; item: unknown; value?: unknown; error?: string }[]) {
  const counts = new Map<string, number>()
  for (const row of rows) {
    if (row.error === undefined && typeof row.value === 'string' && row.value)
      counts.set(row.value, (counts.get(row.value) ?? 0) + 1)
  }
  const winnerVotes = [...counts.values()].reduce((highest, count) => Math.max(highest, count), 0)
  const winners = [...counts.keys()].filter((key) => counts.get(key) === winnerVotes)
  if (winners.length !== 1) throw new Error(winnerVotes ? '最高票平票' : '没有有效的计票结果')
  return { winner: winners[0], winnerVotes, votes: Object.fromEntries(counts), results: rows }
}
