import { z } from 'zod'
import type { Graph } from '../shared/workflow'
import type { Engine } from './engine'
import { analyzeWorkflowRun, generateGraph, type AiOptions, type Fetch } from './network'
import type { ObserveStep } from './runner'
import { sensitiveField } from './utils'
import { parseRunnableGraph } from './workflows'

const truncated = '（已截断）'
const analysisResult = z.discriminatedUnion('verdict', [
  z.strictObject({ verdict: z.literal('pass') }),
  z.strictObject({ verdict: z.literal('revise'), graph: z.object({}).passthrough() }),
  z.strictObject({ verdict: z.literal('unverified'), reason: z.string().trim().min(1).max(500) })
])

function evidenceSample(value: unknown, key: string): unknown {
  let budget = 2400
  function visit(item: unknown, depth: number): unknown {
    if (budget <= 0) return truncated
    budget -= 8
    if (typeof item === 'string') {
      const limit = Math.min(800, budget)
      const text = item
        .slice(0, limit + key.length)
        .replaceAll(key, 'REPLACE_ME')
        .slice(0, limit)
      budget -= text.length
      return item.length > limit ? text + truncated : text
    }
    if (item === null || typeof item !== 'object') return item
    if (!depth) return truncated
    if (Array.isArray(item)) {
      const rows = item.slice(0, 10).map((r) => (budget > 0 ? visit(r, depth - 1) : truncated))
      if (item.length > 10) rows.push(truncated)
      return rows
    }
    const fields: [string, unknown][] = []
    for (const [name, entry] of Object.entries(item)) {
      if (fields.length >= 16 || budget <= 0) {
        fields.push([truncated, true])
        break
      }
      fields.push([String(visit(name, depth - 1)), sensitiveField.test(name) ? 'REPLACE_ME' : visit(entry, depth - 1)])
    }
    return Object.fromEntries(fields)
  }
  return visit(value, 6)
}

function captureEvidence(key: string) {
  const bucket = (limit: number) => ({ samples: [] as unknown[], omitted: 0, limit })
  const evidence = { terminal: bucket(8), failures: bucket(8), other: bucket(16) }
  const observeStep: ObserveStep = ({ step, terminal, output, ...location }) => {
    const group = step.error !== undefined ? evidence.failures : terminal ? evidence.terminal : evidence.other
    if (group.samples.length >= group.limit) {
      group.omitted++
      return
    }
    const { nodeId, type, attempts, error, details, notification } = step
    const result = type === 'notification' && notification ? { simulated: true } : output
    group.samples.push(
      evidenceSample({ ...location, nodeId, type, attempts, error, details, notification, output: result }, key)
    )
  }
  return { observeStep, evidence }
}

export async function reviseWithDebug(
  engine: Engine,
  options: AiOptions,
  fetcher: Fetch,
  id: string,
  draft: Graph,
  expectation: string,
  inputs: Record<string, unknown>,
  entryNodeId: string
): Promise<Graph> {
  let candidate = await generateGraph(options, expectation, fetcher, draft, entryNodeId)
  for (let attempt = 1; attempt <= 3; attempt++) {
    const { observeStep, evidence } = captureEvidence(options.key)
    let graph: Graph | undefined
    let error: string | undefined
    let blocked: string[] = []
    try {
      graph = parseRunnableGraph(candidate)
      ;({ error, blocked } = await engine.verifyCandidate(id, graph, inputs, entryNodeId, observeStep))
    } catch (cause) {
      error = cause instanceof Error ? cause.message : '无法运行候选流程'
    }
    const parsed = analysisResult.safeParse(
      await analyzeWorkflowRun(
        options,
        graph ?? candidate,
        expectation,
        {
          entryNodeId,
          status: error === undefined && !blocked.length ? 'success' : 'failed',
          error: evidenceSample(error, options.key),
          blocked,
          ...evidence
        },
        fetcher
      )
    )
    if (!parsed.success) throw new Error('AI 返回的验证结果格式无效')
    const verdict = parsed.data
    if (verdict.verdict === 'unverified') throw new Error(`未能验证修改结果：${verdict.reason}`)
    if (verdict.verdict === 'pass') {
      if (blocked.length) throw new Error('未能验证修改结果：存在需要手动运行的节点')
      if (!graph || error !== undefined) throw new Error('未能验证修改结果：候选流程未成功执行')
      return graph
    }
    candidate = verdict.graph
  }
  throw new Error('三轮内未能验证修改结果')
}
