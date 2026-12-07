import { createHash, randomUUID } from 'node:crypto'
import { normalize } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import type { Run, RunCall, RunStep } from '../shared/ipc'
import { builtinWorkflow, publicIpWorkflowId } from '../shared/builtin-workflows'
import {
  adjacency,
  analyzeParallelScopes,
  changeConfig,
  changeKey,
  executionEntries,
  executionEntry,
  isChangeNode,
  isTrigger,
  outputOf,
  renderExpression,
  upstreamOf,
  type CallNode,
  type ChangeNode,
  type FileWatchOutput,
  type FlowEdge,
  type FlowNode,
  type Workflow
} from '../shared/workflow'
import { executeAction, tallyVotes } from './actions'
import { collectBatch, type BatchResult } from './batch'
import { HttpError, pollHttp, type AiOptions, type Fetch } from './network'
import type { QueuedTask, State, Storage } from './storage'
import { errorMessage, validateInputs } from './utils'

type RunServices = { fetcher: Fetch; ai: () => AiOptions; notify: (title: string, body: string) => void }
export type ObserveStep = (obs: {
  workflowId: string
  callPath?: string
  itemIndex?: number
  step: RunStep
  edgeId?: string
  port?: FlowEdge['port']
  terminal: boolean
  output: unknown
}) => void
type Observation = { type: 'httpPoll'; value: unknown } | { type: 'valueChange'; fingerprint: string; value: unknown }
type CallScope = { anchor: string; fingerprint: string; path: string }
type CalledBaseline = { anchor: string; fingerprint: string; value: unknown }
type RunContext = {
  flow: Workflow
  dependencies: Workflow[]
  byId: Map<string, Workflow>
  store: Storage
  services: RunServices
  signal: AbortSignal
  observations: Map<ChangeNode, Observation>
  calledBaselines: Map<string, CalledBaseline>
  observeStep?: ObserveStep
  blocked?: Set<string>
}

export function manualPayload(entry: FlowNode, inputs: Record<string, unknown>): unknown {
  const triggeredAt = new Date().toISOString()
  if (entry.type === 'input') return inputs
  if (entry.type === 'fileWatch')
    return { watchPath: normalize(entry.path), detectedAt: triggeredAt, changes: [] } satisfies FileWatchOutput
  return entry.type === 'system' ? { event: 'manual', triggeredAt, state: null, appId: null } : { triggeredAt }
}

const sameChangeCfg = (flow: Workflow | undefined, node: ChangeNode) => {
  const cur = flow?.nodes.find((i) => i.id === node.id)
  return Boolean(cur && cur.type === node.type && isChangeNode(cur) && changeConfig(cur) === changeConfig(node))
}

function valueFingerprint(flow: Workflow, node: FlowNode, byId: Map<string, Workflow>): string {
  const upstream = [...upstreamOf(flow, node.id), node]
  const relevant = new Set(upstream.map((i) => i.id))
  const norm = (nodes: FlowNode[], edges: FlowEdge[]) => ({
    nodes: nodes.map(({ x: _x, y: _y, name: _name, ...cfg }) => cfg).sort((a, b) => a.id.localeCompare(b.id)),
    edges: edges.map(({ from, to, port }) => `${from}:${to}:${port}`).sort()
  })
  const included = new Map<string, ReturnType<typeof norm>>()
  const include = (nodes: FlowNode[]) => {
    for (const i of nodes) {
      if (i.type !== 'call') continue
      const child = byId.get(i.workflowId)
      if (!child || included.has(child.id)) continue
      included.set(child.id, norm(child.nodes, child.edges))
      include(child.nodes)
    }
  }
  include(upstream)
  const graph = norm(
    upstream,
    flow.edges.filter((e) => relevant.has(e.from) && relevant.has(e.to))
  )
  return createHash('sha256')
    .update(JSON.stringify([graph, [...included].sort(([a], [b]) => a.localeCompare(b))]))
    .digest('hex')
}

const nodeRedactions: Partial<Record<FlowNode['type'], Record<string, unknown>>> = {
  http: { url: '', headers: [], body: '' },
  httpPoll: { url: '', headers: [] },
  notification: { title: '', body: '' },
  fileWrite: { content: '' },
  llm: { system: '', prompt: '' },
  call: { args: {} },
  output: { fields: {} },
  parallel: { items: '' },
  extract: { value: '', mode: '', selector: '' },
  collect: { value: '' },
  valueChange: { value: '' }
}
const historySnapshot = (flow: Workflow): Workflow => ({
  ...flow,
  nodes: flow.nodes.map((n) =>
    n.type === 'vote'
      ? { ...n, items: '', ...(n.value === undefined ? {} : { value: '' }) }
      : nodeRedactions[n.type]
        ? ({ ...n, ...nodeRedactions[n.type] } as FlowNode)
        : n
  )
})

const pickKeys: Partial<Record<FlowNode['type'], string[]>> = {
  http: ['status'],
  httpPoll: ['status', 'triggeredAt', 'changed'],
  fileRead: ['path'],
  parallel: ['count'],
  vote: ['winner', 'winnerVotes', 'votes'],
  valueChange: ['changed']
}
function historyOutput(node: FlowNode, output: unknown): unknown {
  if (node.type === 'input' || node.type === 'extract') return undefined
  if (node.type === 'llm') return { format: node.format }
  if (node.type === 'call') return { fields: Object.keys(output as object) }
  if (node.type === 'collect') {
    const { values, results } = output as { values: unknown[]; results: unknown[] }
    return { count: results.length, succeeded: values.length }
  }
  const keys = pickKeys[node.type]
  return keys ? Object.fromEntries(keys.map((k) => [k, (output as Record<string, unknown>)[k]])) : output
}

async function runWithRetry(
  node: FlowNode,
  step: RunStep & { attempts: number },
  signal: AbortSignal,
  fn: () => Promise<unknown>
) {
  for (;;) {
    signal.throwIfAborted()
    step.attempts++
    try {
      const out = await fn()
      signal.throwIfAborted()
      return out
    } catch (error) {
      signal.throwIfAborted()
      if (!('retry' in node) || !node.retry || step.attempts > node.retry.count) throw error
      await wait(node.retry.seconds * 1000, undefined, { signal })
    }
  }
}

async function runAll(tasks: Promise<unknown>[]): Promise<void> {
  const rejected = (await Promise.allSettled(tasks)).find((r): r is PromiseRejectedResult => r.status === 'rejected')
  if (rejected) throw rejected.reason
}

async function observeChange(
  ctx: RunContext,
  node: ChangeNode,
  step: RunStep,
  outputs: Record<string, unknown>,
  call?: CallScope,
  changes = ctx.calledBaselines
) {
  const { flow, byId, store, services, signal, observations } = ctx
  const baselines = store.state.pollBaselines
  const matches = sameChangeCfg(
    store.state.workflows.find((i) => i.id === flow.id),
    node
  )
  const key = changeKey(flow.id, node.id)
  const calledKey = call && `${flow.id}.call.${call.path}.${node.id}`
  const called = calledKey ? (baselines[calledKey] as CalledBaseline | undefined) : undefined
  let value: unknown
  let fingerprint = ''
  let reading: Record<string, unknown> = {}
  if (node.type === 'valueChange') {
    value = renderExpression(node.value, outputs)
    fingerprint = call?.fingerprint ?? valueFingerprint(flow, node, byId)
  } else {
    const host = URL.parse(node.url)?.host
    if (host) step.details = { host }
    const res = await pollHttp(node, services.fetcher, signal)
    signal.throwIfAborted()
    value = res.value
    reading = res
  }
  const base = call
    ? called
    : matches
      ? (baselines[key] as { fingerprint?: string; value: unknown } | undefined)
      : undefined
  const known = call
    ? called?.fingerprint === call.fingerprint
    : node.type === 'valueChange'
      ? (base as { fingerprint?: string } | undefined)?.fingerprint === fingerprint
      : matches && Object.hasOwn(baselines, key)
  const previous = known ? (call || node.type === 'valueChange' ? base?.value : baselines[key]) : null
  if (calledKey && call) changes.set(calledKey, { anchor: call.anchor, fingerprint: call.fingerprint, value })
  else
    observations.set(
      node,
      node.type === 'valueChange' ? { type: 'valueChange', fingerprint, value } : { type: 'httpPoll', value }
    )
  return { ...reading, value, previous, changed: known && !isDeepStrictEqual(previous, value) }
}

const blockedTypes = new Set<FlowNode['type']>(['httpPoll', 'fileRead', 'fileWrite', 'fileCopy', 'llm'])

async function executeGraph(
  ctx: RunContext,
  graph: Workflow,
  entry: FlowNode,
  input: unknown,
  recordStep: (step: RunStep, edge?: FlowEdge) => Promise<void>,
  scope?: CallScope,
  changes = ctx.calledBaselines
) {
  const { flow, byId, services, signal } = ctx
  const { byId: nodes, outgoing } = adjacency(graph)
  const scopes = analyzeParallelScopes(graph)
  const collected = new Map<string, BatchResult[]>()
  const outputs: Record<string, unknown> = Object.create(null)
  let graphError: string | undefined

  type Iteration = {
    stopAt?: string
    itemIndex: number
    error?: string
    collectorIn?: FlowEdge
    reached?: boolean
    record: (n: FlowNode, s: RunStep, e?: FlowEdge) => void
  }

  const executeCall = async (node: CallNode, step: RunStep, curOut: Record<string, unknown>, itemIndex?: number) => {
    const target = byId.get(node.workflowId)
    if (!target) throw new Error('任务快照缺少子工作流')
    const origin = scope ?? { anchor: node.id, fingerprint: valueFingerprint(flow, node, byId) }
    const basePath = scope ? `${scope.path}.${node.id}` : node.id
    const path = itemIndex === undefined ? basePath : `${basePath}.item-${itemIndex}`
    const values = Object.fromEntries(Object.entries(node.args).map(([k, expr]) => [k, renderExpression(expr, curOut)]))
    validateInputs(target, values)
    const targetEntry = executionEntry(target, node.entryNodeId)
    if (!targetEntry) throw new Error('子工作流缺少有效入口')
    const call: RunCall = {
      workflow: historySnapshot(target),
      entryNodeId: targetEntry.id,
      item: itemIndex,
      steps: [],
      edges: []
    }
    ;(step.calls ??= []).push(call)
    const childChanges = new Map<string, CalledBaseline>()
    const res = await executeGraph(
      ctx,
      target,
      targetEntry,
      manualPayload(targetEntry, values),
      async (cs, edge) => {
        call.steps.push(cs)
        if (edge) call.edges.push(edge.id)
      },
      { ...origin, path },
      childChanges
    )
    signal.throwIfAborted()
    if (res.error !== undefined) throw new Error(res.error)
    for (const [k, v] of childChanges) changes.set(k, v)
    return res.value
  }

  const executeParallel = async (
    node: Extract<FlowNode, { type: 'parallel' }>,
    items: unknown[],
    startEdges: FlowEdge[],
    curOut: Record<string, unknown>
  ) => {
    const collectorId = scopes.collectorByParallel.get(node.id)
    const bodyOrder: string[] = []
    const bodyTraces = new Map<
      string,
      { node: FlowNode; iterations: { index: number; step: RunStep }[]; edge?: FlowEdge }
    >()
    const batchResults = await collectBatch(items, signal, async (item, index) => {
      const itemOut: Record<string, unknown> = Object.assign(Object.create(null), curOut, {
        [node.id]: { item, index }
      })
      const iter: Iteration = {
        stopAt: collectorId,
        itemIndex: index,
        record: (bodyNode, bodyStep, bodyEdge) => {
          let trace = bodyTraces.get(bodyNode.id)
          if (!trace) {
            trace = { node: bodyNode, iterations: [], edge: bodyEdge }
            bodyTraces.set(bodyNode.id, trace)
            bodyOrder.push(bodyNode.id)
          } else trace.edge ??= bodyEdge
          trace.iterations.push({ index, step: bodyStep })
        }
      }
      await runAll(startEdges.map((e) => executeNode(nodes.get(e.to)!, e, itemOut, iter)))
      if (iter.error !== undefined) throw new Error(iter.error)
      return { outputs: itemOut, reached: iter.reached, collectorIn: iter.collectorIn }
    })
    signal.throwIfAborted()
    for (const id of bodyOrder) {
      const trace = bodyTraces.get(id)!
      trace.iterations.sort((a, b) => a.index - b.index)
      const calls: RunCall[] = []
      let succeeded = 0
      let startedAt: string | undefined
      let finishedAt: string | undefined
      for (const { step } of trace.iterations) {
        if (step.calls) calls.push(...step.calls)
        if (!step.error) succeeded++
        if (step.startedAt && (!startedAt || step.startedAt < startedAt)) startedAt = step.startedAt
        if (step.finishedAt && (!finishedAt || step.finishedAt > finishedAt)) finishedAt = step.finishedAt
      }
      await recordStep(
        {
          nodeId: trace.node.id,
          type: trace.node.type,
          startedAt,
          finishedAt,
          output: { total: trace.iterations.length, succeeded, failed: trace.iterations.length - succeeded },
          iterations: trace.iterations,
          ...(calls.length ? { calls } : {})
        },
        trace.edge
      )
    }
    if (!collectorId) return
    const collector = nodes.get(collectorId)!
    const expr =
      collector.type === 'collect' ? collector.value : collector.type === 'vote' ? (collector.value ?? 'null') : 'null'
    let collectorEdge: FlowEdge | undefined
    const rows: BatchResult[] = []
    for (const row of batchResults) {
      if (row.error !== undefined) rows.push({ index: row.index, item: row.item, error: row.error })
      else {
        const done = row.value as { outputs: Record<string, unknown>; reached?: boolean; collectorIn?: FlowEdge }
        if (!done.reached) continue
        collectorEdge ??= done.collectorIn
        try {
          rows.push({ index: row.index, item: row.item, value: renderExpression(expr, done.outputs) })
        } catch (error) {
          rows.push({ index: row.index, item: row.item, error: errorMessage(error) })
        }
      }
    }
    collected.set(collectorId, rows)
    await executeNode(collector, collectorEdge ?? graph.edges.find((e) => e.to === collectorId), curOut)
  }

  const executeNode = async (
    node: FlowNode,
    incoming: FlowEdge | undefined,
    curOut: Record<string, unknown>,
    iter?: Iteration
  ) => {
    if (signal.aborted || (iter ? iter.error !== undefined : graphError !== undefined)) return
    if (iter && iter.stopAt === node.id) {
      iter.reached = true
      iter.collectorIn = incoming
      return
    }
    const step: RunStep & { attempts: number } = {
      nodeId: node.id,
      type: node.type,
      startedAt: new Date().toISOString(),
      attempts: 0
    }
    let port: FlowEdge['port'] = 'next'
    const edges = outgoing.get(node.id) ?? []
    let output: unknown
    let parallelItems: unknown[] | undefined
    try {
      if (
        ctx.blocked &&
        (blockedTypes.has(node.type) || (node.type === 'http' && !(scope && graph.id === publicIpWorkflowId)))
      ) {
        ctx.blocked.add(scope ? `${scope.path}.${node.id}` : node.id)
        throw new Error('该节点需要在手动运行中验证')
      }
      if (isTrigger(node) || node.type === 'input') {
        output = input
        step.attempts = 1
      } else {
        output = await runWithRetry(node, step, signal, async () => {
          if (node.type === 'parallel') {
            const items = renderExpression(node.items, curOut)
            if (!Array.isArray(items)) throw new Error('并行遍历需要数组')
            parallelItems = items
            return { count: items.length }
          }
          if (node.type === 'collect') {
            const rows = collected.get(node.id)
            if (!rows) throw new Error('汇总结果节点需连接在并行遍历下游')
            return { values: rows.filter((r) => r.error === undefined).map((r) => r.value), results: rows }
          }
          if (node.type === 'vote' && collected.has(node.id)) return tallyVotes(collected.get(node.id)!)
          if (isChangeNode(node)) return observeChange(ctx, node, step, curOut, scope, changes)
          return node.type === 'call'
            ? executeCall(node, step, curOut, iter?.itemIndex)
            : executeAction(node, curOut, signal, services, step)
        })
      }
      if (node.type === 'condition') port = (output as { matched: boolean }).matched ? 'yes' : 'no'
      step.output = historyOutput(node, output)
    } catch (error) {
      step.error = signal.aborted
        ? signal.reason === 'latest'
          ? '已被新事件中断'
          : '应用正在退出'
        : errorMessage(error)
      if (!signal.aborted) {
        port = 'error'
        if (!edges.some((e) => e.port === 'error')) {
          if (iter) iter.error ??= step.error
          else graphError ??= step.error
        }
        output = {
          error: {
            message: step.error,
            attempts: step.attempts,
            ...(error instanceof HttpError ? { status: error.status } : {})
          }
        }
      }
    }
    step.finishedAt = new Date().toISOString()
    curOut[node.id] = output
    ctx.observeStep?.({
      workflowId: graph.id,
      callPath: scope?.path,
      itemIndex: iter?.itemIndex,
      step,
      edgeId: incoming?.id,
      port,
      terminal: !scope && !edges.some((e) => e.port === port),
      output
    })
    if (iter) iter.record(node, step, incoming)
    else await recordStep(step, incoming)
    if (signal.aborted || (iter ? iter.error !== undefined : graphError !== undefined)) return
    if (node.type === 'parallel' && port === 'next' && parallelItems !== undefined) {
      const startEdges = edges.filter((e) => e.port === 'next')
      if (startEdges.length) await executeParallel(node, parallelItems, startEdges, curOut)
      return
    }
    await runAll(edges.filter((e) => e.port === port).map((e) => executeNode(nodes.get(e.to)!, e, curOut, iter)))
  }

  await executeNode(entry, undefined, outputs)
  const output = outputOf(graph)
  if (graphError !== undefined || signal.aborted) return { error: graphError, outputs, collected }
  if (!output || Object.keys(output.fields).length === 0) return { value: {}, outputs, collected }
  const value = outputs[output.id] as Record<string, unknown> | undefined
  if (value) return { value, outputs, collected }
  if (!scope && executionEntries(graph).length > 1 && !upstreamOf(graph, output.id).includes(entry))
    return { value: {}, outputs, collected }
  const error = '子工作流未到达输出节点'
  const step = { nodeId: output.id, type: output.type, error }
  ctx.observeStep?.({ workflowId: graph.id, callPath: scope?.path, terminal: !scope, step, output: undefined })
  await recordStep(step)
  return { error, outputs, collected }
}

function commitBaselines(draft: State, ctx: RunContext, status: Run['status']): void {
  const { flow, dependencies, observations, calledBaselines } = ctx
  const current = draft.workflows.find((i) => i.id === flow.id)
  if (status !== 'success') return
  const liveById = new Map(
    [...draft.workflows, ...dependencies.flatMap((c) => builtinWorkflow(c.id) ?? [])].map((w) => [w.id, w])
  )
  if (current) {
    const fingerprints = new Map<string, string>()
    for (const [key, baseline] of calledBaselines) {
      const anchor = current.nodes.find((n) => n.id === baseline.anchor)
      if (!anchor) continue
      const fp = fingerprints.get(anchor.id) ?? valueFingerprint(current, anchor, liveById)
      fingerprints.set(anchor.id, fp)
      if (fp === baseline.fingerprint) draft.pollBaselines[key] = { fingerprint: fp, value: baseline.value }
    }
  }
  for (const [node, obs] of observations) {
    if (!sameChangeCfg(current, node)) continue
    const key = changeKey(flow.id, node.id)
    if (obs.type === 'httpPoll') draft.pollBaselines[key] = obs.value
    else if (current && obs.fingerprint === valueFingerprint(current, node, liveById))
      draft.pollBaselines[key] = { fingerprint: obs.fingerprint, value: obs.value }
  }
}

export async function executeJob(options: {
  job: QueuedTask
  trigger: FlowNode
  durable: boolean
  store: Storage
  services: RunServices
  signal: AbortSignal
  onStarted?: () => void
}): Promise<void> {
  const { job, trigger, durable, store, services, signal, onStarted } = options
  const { flow, payload } = job
  const run: Run = {
    id: randomUUID(),
    workflowId: flow.id,
    name: flow.name,
    workflow: historySnapshot(flow),
    taskId: job.id,
    source: job.source,
    entryNodeId: trigger.id,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    status: 'running',
    steps: [],
    edges: []
  }
  const started = await store.change((draft) => {
    if (durable) {
      const queued = draft.queue.find((i) => i.id === job.id)
      if (!queued || queued.runId || (!job.allowDisabled && !draft.workflows.find((i) => i.id === flow.id)?.enabled))
        return false
      queued.runId = run.id
    }
    draft.runs.unshift(run)
    return true
  })
  onStarted?.()
  if (!started) return
  const dependencies = job.dependencies ?? []
  const ctx: RunContext = {
    flow,
    dependencies,
    byId: new Map(dependencies.map((c) => [c.id, c])),
    store,
    services,
    signal,
    observations: new Map(),
    calledBaselines: new Map()
  }
  const findRun = (draft: State) => draft.runs.find((i) => i.id === run.id)
  let failed = false
  try {
    failed =
      (
        await executeGraph(ctx, flow, trigger, payload, async (step, inc) => {
          await store.change((d) => {
            const rec = findRun(d)
            if (rec) {
              rec.steps.push(step)
              if (inc) rec.edges.push(inc.id)
            }
          })
        })
      ).error !== undefined
  } catch (error) {
    failed = true
    throw error
  } finally {
    await store.change((draft) => {
      const rec = findRun(draft)
      if (!rec) return
      rec.status = signal.aborted
        ? signal.reason === 'latest'
          ? 'cancelled'
          : 'interrupted'
        : failed
          ? 'failed'
          : 'success'
      rec.finishedAt = new Date().toISOString()
      if (job.source !== 'preview' && !signal.aborted) commitBaselines(draft, ctx, rec.status)
      const queued = draft.queue.find((i) => i.id === job.id)
      if (queued && rec.status === 'interrupted') delete queued.runId
      else if (queued) draft.queue = draft.queue.filter((i) => i.id !== job.id)
      draft.runs = draft.runs.filter((i, idx) => idx < 100 || i.status === 'running')
    })
  }
}

export async function executeCandidate(options: {
  flow: Workflow
  entry: FlowNode
  inputs: Record<string, unknown>
  dependencies: Workflow[]
  store: Storage
  fetcher: Fetch
  signal: AbortSignal
  observeStep: ObserveStep
}) {
  const { flow, entry, inputs, dependencies, store, fetcher, signal, observeStep } = options
  const blocked = new Set<string>()
  const ctx: RunContext = {
    flow,
    dependencies,
    byId: new Map(dependencies.map((c) => [c.id, c])),
    store,
    signal,
    services: {
      fetcher,
      ai: () => {
        throw new Error('AI 节点需要在手动运行中验证')
      },
      notify: () => {}
    },
    observations: new Map(),
    calledBaselines: new Map(),
    observeStep,
    blocked
  }
  const res = await executeGraph(ctx, flow, entry, manualPayload(entry, inputs), async () => {})
  if (signal.aborted) throw new Error(signal.reason === 'shutdown' ? '应用正在退出' : '候选流程试跑超时')
  return { error: res.error, blocked: [...blocked] }
}
