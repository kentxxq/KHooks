import { createHash, randomUUID } from 'node:crypto'
import { normalize } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import type { Run, RunCall, RunStep } from '../shared/ipc'
import { builtinWorkflow } from '../shared/builtin-workflows'
import {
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
import { HttpError, pollHttp, samePollValue, type AiOptions, type Fetch } from './network'
import type { QueuedTask, State, Storage } from './storage'
import { validateInputs } from './sub-workflows'

export type RunServices = {
  fetcher: Fetch
  ai: () => AiOptions
  notify: (title: string, body: string) => void
}

type Observation = { type: 'httpPoll'; value: unknown } | { type: 'valueChange'; fingerprint: string; value: unknown }
type CallOrigin = { anchor: string; fingerprint: string }
type CallScope = CallOrigin & { path: string }
type CalledBaseline = CallOrigin & { value: unknown }

type RunContext = {
  flow: Workflow
  dependencies: Workflow[]
  byId: Map<string, Workflow>
  store: Storage
  services: RunServices
  signal: AbortSignal
  observations: Map<ChangeNode, Observation>
  calledBaselines: Map<string, CalledBaseline>
}

type IterationContext = {
  stopAt?: string
  itemIndex: number
  aborted: () => boolean
  onError: (message: string) => void
  onReachCollector: (edge?: FlowEdge) => void
  record: (node: FlowNode, step: RunStep, incoming?: FlowEdge) => void
}

export function manualPayload(entry: FlowNode, inputs: Record<string, unknown>): unknown {
  const triggeredAt = new Date().toISOString()
  switch (entry.type) {
    case 'input':
      return inputs
    case 'fileWatch':
      return { watchPath: normalize(entry.path), detectedAt: triggeredAt, changes: [] } satisfies FileWatchOutput
    case 'system':
      return { event: 'manual', triggeredAt, state: null, appId: null }
    default:
      return { triggeredAt }
  }
}

function matchesChangeConfig(flow: Workflow | undefined, node: ChangeNode): boolean {
  const current = flow?.nodes.find((item) => item.id === node.id)
  if (!current || !isChangeNode(current) || current.type !== node.type) return false
  return changeConfig(current) === changeConfig(node)
}

function valueFingerprint(flow: Workflow, node: FlowNode, dependencies: Workflow[]): string {
  const upstream = [...upstreamOf(flow, node.id), node]
  const relevant = new Set(upstream.map((item) => item.id))
  const normalized = (nodes: FlowNode[], edges: FlowEdge[]) => ({
    nodes: nodes.map(({ x: _x, y: _y, name: _name, ...config }) => config).sort((a, b) => a.id.localeCompare(b.id)),
    edges: edges.map(({ from, to, port }) => `${from}:${to}:${port}`).sort()
  })
  const byId = new Map(dependencies.map((child) => [child.id, child]))
  const included = new Map<string, ReturnType<typeof normalized>>()
  function include(nodes: FlowNode[]): void {
    for (const item of nodes) {
      if (item.type !== 'call') continue
      const child = byId.get(item.workflowId)
      if (!child || included.has(child.id)) continue
      included.set(child.id, normalized(child.nodes, child.edges))
      include(child.nodes)
    }
  }
  include(upstream)
  const graph = normalized(
    upstream,
    flow.edges.filter((edge) => relevant.has(edge.from) && relevant.has(edge.to))
  )
  return createHash('sha256')
    .update(JSON.stringify([graph, [...included].sort(([a], [b]) => a.localeCompare(b))]))
    .digest('hex')
}

function historySnapshot(flow: Workflow): Workflow {
  return { ...flow, nodes: flow.nodes.map(historyNode) }
}

function historyNode(node: FlowNode): FlowNode {
  switch (node.type) {
    case 'http':
      return { ...node, url: '', headers: [], body: '' }
    case 'httpPoll':
      return { ...node, url: '', headers: [] }
    case 'notification':
      return { ...node, title: '', body: '' }
    case 'fileWrite':
      return { ...node, content: '' }
    case 'llm':
      return { ...node, system: '', prompt: '' }
    case 'call':
      return { ...node, args: {} }
    case 'output':
      return { ...node, fields: {} }
    case 'parallel':
      return { ...node, items: '' }
    case 'extract':
      return { ...node, value: '', mode: '', selector: '' }
    case 'vote':
      return { ...node, items: '', ...(node.value === undefined ? {} : { value: '' }) }
    case 'collect':
      return { ...node, value: '' }
    case 'valueChange':
      return { ...node, value: '' }
    default:
      return node
  }
}

function historyOutput(node: FlowNode, output: unknown): unknown {
  switch (node.type) {
    case 'http':
      return { status: (output as { status: number }).status }
    case 'httpPoll': {
      const { status, triggeredAt, changed } = output as { status: number; triggeredAt: string; changed?: boolean }
      return { status, triggeredAt, changed }
    }
    case 'fileRead': {
      const { path } = output as { path: string }
      return { path }
    }
    case 'llm':
      return { format: node.format }
    case 'input':
    case 'extract':
      return undefined
    case 'call':
      return { fields: Object.keys(output as object) }
    case 'parallel':
      return { count: (output as { count: number }).count }
    case 'collect': {
      const { values, results } = output as { values: unknown[]; results: unknown[] }
      return { count: results.length, succeeded: values.length }
    }
    case 'vote': {
      const { winner, winnerVotes, votes } = output as {
        winner: string
        winnerVotes: number
        votes: Record<string, number>
      }
      return { winner, winnerVotes, votes }
    }
    case 'valueChange':
      return { changed: (output as { changed: boolean }).changed }
    default:
      return output
  }
}

async function runWithRetry(
  node: FlowNode,
  step: RunStep & { attempts: number },
  signal: AbortSignal,
  runAction: () => Promise<unknown>
): Promise<unknown> {
  while (true) {
    signal.throwIfAborted()
    step.attempts++
    try {
      const output = await runAction()
      signal.throwIfAborted()
      return output
    } catch (error) {
      signal.throwIfAborted()
      if (!('retry' in node) || !node.retry || step.attempts > node.retry.count) throw error
      await wait(node.retry.seconds * 1000, undefined, { signal })
    }
  }
}

async function observeChange(
  ctx: RunContext,
  node: ChangeNode,
  step: RunStep,
  outputs: Record<string, unknown>,
  call?: CallScope,
  changes = ctx.calledBaselines
) {
  const { flow, dependencies, store, services, signal, observations } = ctx
  const state = store.state
  const current = state.workflows.find((item) => item.id === flow.id)
  const key = changeKey(flow.id, node.id)
  const matches = matchesChangeConfig(current, node)
  const calledKey = call && `${flow.id}.call.${call.path}.${node.id}`
  const called = calledKey ? (state.pollBaselines[calledKey] as CalledBaseline | undefined) : undefined
  const knownCalled = called !== undefined && called.fingerprint === call?.fingerprint
  const remember = (observation: Observation, value: unknown) => {
    if (call && calledKey) changes.set(calledKey, { anchor: call.anchor, fingerprint: call.fingerprint, value })
    else observations.set(node, observation)
  }
  if (node.type === 'valueChange') {
    const value = renderExpression(node.value, outputs)
    const fingerprint = call?.fingerprint ?? valueFingerprint(flow, node, dependencies)
    const baseline = call
      ? called
      : matches
        ? (state.pollBaselines[key] as { fingerprint: string; value: unknown } | undefined)
        : undefined
    const known = baseline?.fingerprint === fingerprint
    const previous = known ? baseline.value : null
    remember({ type: 'valueChange', fingerprint, value }, value)
    return { value, previous, changed: known && !samePollValue(previous, value) }
  }
  const host = URL.parse(node.url)?.host
  if (host) step.details = { host }
  const reading = await pollHttp(node, services.fetcher, signal)
  signal.throwIfAborted()
  const known = call ? knownCalled : matches && Object.hasOwn(state.pollBaselines, key)
  const previous = known ? (call ? called?.value : state.pollBaselines[key]) : null
  remember({ type: 'httpPoll', value: reading.value }, reading.value)
  return { ...reading, previous, changed: known && !samePollValue(previous, reading.value) }
}

async function executeGraph(
  ctx: RunContext,
  graph: Workflow,
  entry: FlowNode,
  input: unknown,
  recordStep: (step: RunStep, edge?: FlowEdge) => Promise<void>,
  scope?: CallScope,
  changes = ctx.calledBaselines
): Promise<{
  error?: string
  value?: Record<string, unknown>
  outputs: Record<string, unknown>
  collected: Map<string, BatchResult[]>
}> {
  const { flow, dependencies, byId, services, signal } = ctx
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]))
  const outgoing = new Map<string, FlowEdge[]>()
  for (const edge of graph.edges) {
    const edges = outgoing.get(edge.from)
    if (edges) edges.push(edge)
    else outgoing.set(edge.from, [edge])
  }
  const scopes = analyzeParallelScopes(graph)
  const collected = new Map<string, BatchResult[]>()
  const outputs: Record<string, unknown> = Object.create(null)
  let graphError: string | undefined

  const invoke = async (
    target: Workflow,
    entryNodeId: string | undefined,
    values: Record<string, unknown>,
    step: RunStep,
    childScope: CallScope,
    item?: number
  ) => {
    validateInputs(target, values)
    const targetEntry = executionEntry(target, entryNodeId)
    if (!targetEntry) throw new Error('子工作流缺少有效入口')
    const call: RunCall = { workflow: historySnapshot(target), entryNodeId: targetEntry.id, item, steps: [], edges: [] }
    const calls = (step.calls ??= [])
    calls.push(call)
    const childChanges = new Map<string, CalledBaseline>()
    const result = await executeGraph(
      ctx,
      target,
      targetEntry,
      manualPayload(targetEntry, values),
      async (childStep, edge) => {
        call.steps.push(childStep)
        if (edge) call.edges.push(edge.id)
      },
      childScope,
      childChanges
    )
    signal.throwIfAborted()
    if (result.error !== undefined) throw new Error(result.error)
    for (const [key, value] of childChanges) changes.set(key, value)
    return result.value
  }

  const executeCall = async (
    node: CallNode,
    step: RunStep,
    currentOutputs: Record<string, unknown>,
    itemIndex?: number
  ) => {
    const target = byId.get(node.workflowId)
    if (!target) throw new Error('任务快照缺少子工作流')
    const origin = scope ?? { anchor: node.id, fingerprint: valueFingerprint(flow, node, dependencies) }
    const basePath = scope ? `${scope.path}.${node.id}` : node.id
    const path = itemIndex === undefined ? basePath : `${basePath}.item-${itemIndex}`
    const values = Object.fromEntries(
      Object.entries(node.args).map(([key, expression]) => [key, renderExpression(expression, currentOutputs)])
    )
    return invoke(target, node.entryNodeId, values, step, { ...origin, path }, itemIndex)
  }

  const executeParallel = async (
    node: Extract<FlowNode, { type: 'parallel' }>,
    parallelItems: unknown[],
    startEdges: FlowEdge[],
    currentOutputs: Record<string, unknown>
  ): Promise<void> => {
    const collectorId = scopes.collectorByParallel.get(node.id)
    const bodyOrder: string[] = []
    const bodyTraces = new Map<
      string,
      { node: FlowNode; iterations: { index: number; step: RunStep }[]; edge?: FlowEdge }
    >()
    const batchResults = await collectBatch(parallelItems, signal, async (item, index) => {
      const itemOutputs: Record<string, unknown> = Object.assign(Object.create(null), currentOutputs, {
        [node.id]: { item, index }
      })
      let itemError: string | undefined
      let reachedCollector = false
      let collectorIncoming: FlowEdge | undefined
      const itemContext: IterationContext = {
        stopAt: collectorId,
        itemIndex: index,
        aborted: () => itemError !== undefined,
        onError: (message) => {
          itemError ??= message
        },
        onReachCollector: (edge) => {
          reachedCollector = true
          collectorIncoming = edge
        },
        record: (bodyNode, bodyStep, bodyEdge) => {
          let entryTrace = bodyTraces.get(bodyNode.id)
          if (!entryTrace) {
            entryTrace = { node: bodyNode, iterations: [], edge: bodyEdge }
            bodyTraces.set(bodyNode.id, entryTrace)
            bodyOrder.push(bodyNode.id)
          } else if (!entryTrace.edge && bodyEdge) {
            entryTrace.edge = bodyEdge
          }
          entryTrace.iterations.push({ index, step: bodyStep })
        }
      }
      const branches = await Promise.allSettled(
        startEdges.map((edge) => executeNode(nodes.get(edge.to)!, edge, itemOutputs, itemContext))
      )
      const rejected = branches.find((result) => result.status === 'rejected')
      if (rejected) throw rejected.reason
      if (itemError !== undefined) throw new Error(itemError)
      return { outputs: itemOutputs, reachedCollector, collectorIncoming }
    })
    signal.throwIfAborted()

    for (const id of bodyOrder) {
      const trace = bodyTraces.get(id)!
      trace.iterations.sort((a, b) => a.index - b.index)
      const calls = trace.iterations.flatMap((entryTrace) => entryTrace.step.calls ?? [])
      const succeeded = trace.iterations.filter((entryTrace) => !entryTrace.step.error).length
      const failedCount = trace.iterations.length - succeeded
      const startedAt = trace.iterations
        .map((entryTrace) => entryTrace.step.startedAt)
        .filter((value): value is string => Boolean(value))
        .sort()[0]
      const finishedAt = trace.iterations
        .map((entryTrace) => entryTrace.step.finishedAt)
        .filter((value): value is string => Boolean(value))
        .sort()
        .at(-1)
      await recordStep(
        {
          nodeId: trace.node.id,
          type: trace.node.type,
          startedAt,
          finishedAt,
          output: { total: trace.iterations.length, succeeded, failed: failedCount },
          iterations: trace.iterations,
          ...(calls.length ? { calls } : {})
        },
        trace.edge
      )
    }

    if (!collectorId) return
    const collectorNode = nodes.get(collectorId)!
    const collectorExpr =
      collectorNode.type === 'collect'
        ? collectorNode.value
        : collectorNode.type === 'vote'
          ? (collectorNode.value ?? 'null')
          : 'null'
    let collectorEdge: FlowEdge | undefined
    const rows: BatchResult[] = []
    for (const row of batchResults) {
      if (row.error !== undefined) {
        rows.push({ index: row.index, item: row.item, error: row.error })
        continue
      }
      const done = row.value as {
        outputs: Record<string, unknown>
        reachedCollector: boolean
        collectorIncoming?: FlowEdge
      }
      if (!done.reachedCollector) continue
      collectorEdge ??= done.collectorIncoming
      try {
        rows.push({ index: row.index, item: row.item, value: renderExpression(collectorExpr, done.outputs) })
      } catch (error) {
        rows.push({
          index: row.index,
          item: row.item,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }
    collectorEdge ??= graph.edges.find((edge) => edge.to === collectorId)
    collected.set(collectorId, rows)
    await executeNode(collectorNode, collectorEdge, currentOutputs)
  }

  const executeNode = async (
    node: FlowNode,
    incoming: FlowEdge | undefined,
    currentOutputs: Record<string, unknown>,
    iteration?: IterationContext
  ): Promise<void> => {
    if (signal.aborted || (iteration ? iteration.aborted() : graphError !== undefined)) return
    if (iteration && iteration.stopAt === node.id) {
      iteration.onReachCollector(incoming)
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
      if (isTrigger(node) || node.type === 'input') {
        output = input
        step.attempts = 1
      } else {
        output = await runWithRetry(node, step, signal, async () => {
          if (node.type === 'parallel') {
            const items = renderExpression(node.items, currentOutputs)
            if (!Array.isArray(items)) throw new Error('并行遍历需要数组')
            parallelItems = items
            return { count: items.length }
          }
          if (node.type === 'collect') {
            const rows = collected.get(node.id)
            if (!rows) throw new Error('汇总结果节点需连接在并行遍历下游')
            const values = rows
              .filter((row): row is Extract<BatchResult, { error?: never }> => row.error === undefined)
              .map((row) => row.value)
            return { values, results: rows }
          }
          if (node.type === 'vote' && collected.has(node.id)) {
            return tallyVotes(collected.get(node.id)!)
          }
          if (isChangeNode(node)) return observeChange(ctx, node, step, currentOutputs, scope, changes)
          if (node.type === 'call') return executeCall(node, step, currentOutputs, iteration?.itemIndex)
          return executeAction(node, currentOutputs, signal, services, step)
        })
      }
      if (node.type === 'condition') port = (output as { matched: boolean }).matched ? 'yes' : 'no'
      step.output = historyOutput(node, output)
    } catch (error) {
      step.error = signal.aborted
        ? signal.reason === 'latest'
          ? '已被新事件中断'
          : '应用正在退出'
        : error instanceof Error
          ? error.message
          : String(error)
      if (!signal.aborted) {
        port = 'error'
        if (!edges.some((edge) => edge.port === 'error')) {
          if (iteration) iteration.onError(step.error)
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
    currentOutputs[node.id] = output
    if (iteration) iteration.record(node, step, incoming)
    else await recordStep(step, incoming)
    if (signal.aborted || (iteration ? iteration.aborted() : graphError !== undefined)) return

    if (node.type === 'parallel' && port === 'next' && parallelItems !== undefined) {
      const startEdges = edges.filter((edge) => edge.port === 'next')
      if (startEdges.length) await executeParallel(node, parallelItems, startEdges, currentOutputs)
      return
    }

    const branches = await Promise.allSettled(
      edges
        .filter((edge) => edge.port === port)
        .map((edge) => executeNode(nodes.get(edge.to)!, edge, currentOutputs, iteration))
    )
    const rejected = branches.find((result) => result.status === 'rejected')
    if (rejected) throw rejected.reason
  }

  await executeNode(entry, undefined, outputs)
  const output = outputOf(graph)
  if (graphError !== undefined || signal.aborted) return { error: graphError, outputs, collected }
  if (!output || Object.keys(output.fields).length === 0) return { value: {}, outputs, collected }
  const value = outputs[output.id] as Record<string, unknown> | undefined
  if (!value) {
    if (!scope && executionEntries(graph).length > 1 && !upstreamOf(graph, output.id).includes(entry))
      return { value: {}, outputs, collected }
    const error = '子工作流未到达输出节点'
    await recordStep({ nodeId: output.id, type: output.type, error })
    return { error, outputs, collected }
  }
  return { value, outputs, collected }
}

function commitBaselines(draft: State, ctx: RunContext, status: Run['status']): void {
  const { flow, dependencies, observations, calledBaselines } = ctx
  const current = draft.workflows.find((item) => item.id === flow.id)
  const live = [...draft.workflows, ...dependencies.flatMap((child) => builtinWorkflow(child.id) ?? [])]
  if (status === 'success' && current) {
    const fingerprints = new Map<string, string>()
    for (const [key, baseline] of calledBaselines) {
      const anchor = current.nodes.find((node) => node.id === baseline.anchor)
      if (!anchor) continue
      const fingerprint = fingerprints.get(anchor.id) ?? valueFingerprint(current, anchor, live)
      fingerprints.set(anchor.id, fingerprint)
      if (fingerprint === baseline.fingerprint) {
        draft.pollBaselines[key] = { fingerprint, value: baseline.value }
      }
    }
  }
  for (const [node, observation] of observations) {
    if (!matchesChangeConfig(current, node) || status !== 'success') continue
    const key = changeKey(flow.id, node.id)
    if (observation.type === 'valueChange' && current) {
      if (observation.fingerprint === valueFingerprint(current, node, live)) {
        draft.pollBaselines[key] = { fingerprint: observation.fingerprint, value: observation.value }
      }
    } else if (observation.type === 'httpPoll') {
      draft.pollBaselines[key] = observation.value
    }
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
      const queued = draft.queue.find((item) => item.id === job.id)
      if (
        !queued ||
        queued.runId ||
        (!job.allowDisabled && !draft.workflows.find((item) => item.id === flow.id)?.enabled)
      )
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
    byId: new Map(dependencies.map((child) => [child.id, child])),
    store,
    services,
    signal,
    observations: new Map(),
    calledBaselines: new Map()
  }

  let failed = false
  try {
    const result = await executeGraph(ctx, flow, trigger, payload, async (step, incoming) => {
      await store.change((draft) => {
        const record = draft.runs.find((item) => item.id === run.id)
        if (!record) return
        record.steps.push(step)
        if (incoming) record.edges.push(incoming.id)
      })
    })
    failed = result.error !== undefined
  } catch (error) {
    failed = true
    throw error
  } finally {
    await store.change((draft) => {
      const record = draft.runs.find((item) => item.id === run.id)
      if (!record) return
      record.status = signal.aborted
        ? signal.reason === 'latest'
          ? 'cancelled'
          : 'interrupted'
        : failed
          ? 'failed'
          : 'success'
      record.finishedAt = new Date().toISOString()
      if (job.source !== 'preview' && !signal.aborted) {
        commitBaselines(draft, ctx, record.status)
      }
      const queued = draft.queue.find((item) => item.id === job.id)
      if (queued && record.status === 'interrupted') delete queued.runId
      else if (queued) draft.queue = draft.queue.filter((item) => item.id !== job.id)
      draft.runs = draft.runs.filter((item, index) => index < 100 || item.status === 'running')
    })
  }
}
