import { open, stat } from 'node:fs/promises'
import { isIPv4 } from 'node:net'
import { isAbsolute, normalize } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import writeFileAtomic from 'write-file-atomic'
import { JSONPath } from 'jsonpath-plus'
import type { RunStep } from '../shared/ipc'
import {
  batchScope,
  evaluate,
  parseHttpUrl,
  readField,
  renderExpression,
  renderJson,
  renderTemplate,
  type FlowNode
} from '../shared/workflow'
import { collectBatch, type BatchResult } from './batch'
import { fetchData, runLlm, type AiOptions, type Fetch } from './network'

type Action = Exclude<
  FlowNode,
  {
    type:
      | 'manual'
      | 'interval'
      | 'ip'
      | 'fileWatch'
      | 'httpPoll'
      | 'system'
      | 'input'
      | 'call'
      | 'parallel'
      | 'valueChange'
  }
>
type Outputs = Record<string, unknown>

function convert(value: unknown, mode: 'keep' | 'text' | 'number' | 'boolean'): unknown {
  switch (mode) {
    case 'keep':
      return value
    case 'text':
      return typeof value === 'string' ? value : JSON.stringify(value)
    case 'number': {
      if (typeof value === 'number' && Number.isFinite(value)) return value
      if (typeof value === 'boolean') return Number(value)
      if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value)
      throw new Error('无法转换为数字')
    }
    case 'boolean':
      if (typeof value === 'boolean') return value
      if (value === 1 || value === '1' || value === 'true') return true
      if (value === 0 || value === '0' || value === 'false') return false
      throw new Error('无法转换为布尔值')
  }
}

async function readLocalFile(path: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  if (!(await stat(path)).isFile()) throw new Error('请选择普通文件')
  const file = await open(path, 'r')
  try {
    if (!(await file.stat()).isFile()) throw new Error('请选择普通文件')
    const stream = file.createReadStream({ encoding: 'utf8', autoClose: false, signal })
    let content = ''
    for await (const chunk of stream) content += chunk
    return content
  } finally {
    await file.close()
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
      const details: NonNullable<RunStep['details']> = { method: node.method }
      trace.details = details
      let url: URL
      try {
        url = parseHttpUrl(renderTemplate(node.url, outputs))
      } catch {
        throw new Error('HTTP 请求地址无效')
      }
      details.host = url.host
      let headers: Headers
      try {
        headers = new Headers(
          node.headers.map(({ name, value }): [string, string] => [name, renderTemplate(value, outputs)])
        )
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
      if (node.batch) {
        const items = renderExpression(node.batch.items, outputs)
        if (!Array.isArray(items)) throw new Error('批量提取需要结果数组')
        const extract = { ...node, batch: undefined }
        const fields = node.batch.fields
        const results = await collectBatch(items, signal, async (item) => {
          const row = item as BatchResult | null
          if (!row || typeof row !== 'object' || !Object.hasOwn(row, 'item'))
            throw new Error('批量提取需要请求或遍历结果')
          if (row.error !== undefined) throw new Error(row.error)
          const scope = { ...outputs, [batchScope]: { item: row } }
          const { value } = (await executeAction(extract, scope, signal, services, {})) as { value: unknown }
          if (!fields) return value
          const projected = { ...scope, [batchScope]: { item: row, value } }
          return Object.fromEntries(
            Object.entries(fields).map(([key, expression]) => [key, renderExpression(expression, projected)])
          )
        })
        return { results: results.map((row) => ({ ...row, item: (row.item as BatchResult | null)?.item })) }
      }
      let value = renderExpression(node.value, outputs)
      const mode = renderTemplate(node.mode, outputs)
      const selector = renderTemplate(node.selector, outputs)
      if (mode === 'json') {
        if (!selector.startsWith('$')) throw new Error('JSONPath 必须以 $ 开头')
        let matches: unknown[]
        try {
          if (typeof value === 'string') value = JSON.parse(value)
          matches = JSONPath<unknown[]>({
            path: selector,
            json: value as string | number | boolean | object | null,
            eval: false,
            wrap: true
          })
        } catch {
          throw new Error('输入不是有效 JSON，或 JSONPath 无法解析')
        }
        if (matches.length !== 1 || matches[0] === undefined) throw new Error('JSONPath 必须匹配一个值')
        value = matches[0]
      } else if (mode === 'text') {
        if (typeof value !== 'string') throw new Error('提取需要文本')
        value = selector ? new RegExp(selector).exec(value.trim())?.[1] : value.trim()
        if (value === undefined) throw new Error('文本未匹配到捕获组')
      } else {
        throw new Error('提取模式无效')
      }
      if (node.check === 'ipv4') {
        if (typeof value !== 'string' || !isIPv4(value.trim())) throw new Error('未提取到有效 IPv4')
        value = value.trim()
      }
      return { value }
    }
    case 'vote': {
      const items = renderExpression(node.items, outputs)
      if (!Array.isArray(items)) throw new Error('计票需要数组')
      const counts = new Map<string, number>()
      for (const item of items) {
        const value: unknown = node.field ? readField({ item }, `item.${node.field}`) : item
        if (typeof value === 'string' && value) counts.set(value, (counts.get(value) ?? 0) + 1)
      }
      const winnerVotes = [...counts.values()].reduce((highest, count) => Math.max(highest, count), 0)
      const winners = [...counts.keys()].filter((key) => counts.get(key) === winnerVotes)
      if (winners.length !== 1) throw new Error(winnerVotes ? '最高票平票' : '没有有效的计票结果')
      return { winner: winners[0], winnerVotes, votes: Object.fromEntries(counts) }
    }
    case 'data':
      return {
        value: node.mapping
          ? Object.fromEntries(
              node.mapping.map((field) => [field.key.trim(), convert(renderJson(field.value, outputs), field.convert)])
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
      const details: NonNullable<RunStep['details']> = { format: node.format }
      trace.details = details
      const rawPath = renderTemplate(node.path.trim(), outputs)
      if (!isAbsolute(rawPath) || /^\\\\[?.]\\/.test(rawPath)) throw new Error('文件路径无效')
      const path = normalize(rawPath)
      details.path = path
      if (node.type === 'fileRead') {
        const content = await readLocalFile(path, signal)
        return { path, content: node.format === 'json' ? parseFileJson(content.replace(/^\uFEFF/, '')) : content }
      }
      const value =
        node.format === 'json'
          ? JSON.stringify(renderJson(parseFileJson(node.content), outputs))
          : renderTemplate(node.content, outputs)
      signal.throwIfAborted()
      try {
        await writeFileAtomic(path, value, { encoding: 'utf8' })
      } catch {
        throw new Error('无法写入文件')
      }
      return { path, bytes: Buffer.byteLength(value) }
    }
    case 'llm': {
      const details: NonNullable<RunStep['details']> = { format: node.format }
      trace.details = details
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

function parseFileJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    throw new Error('文件内容不是有效的 JSON')
  }
}
