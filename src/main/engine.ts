import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type { IpSample, Run, RunCall, RunStep, SiteResult } from '../shared/ipc'
import { builtinWorkflow, createPublicIpQuery } from '../shared/builtin-workflows'
import {
  batchScope,
  changeConfig,
  changeKey,
  executionEntries,
  executionEntry,
  graphSchema,
  inputOf,
  isChangeNode,
  isTrigger,
  nodeConfig,
  outputOf,
  upstreamOf,
  readField,
  renderExpression,
  upgradeBatchHttp,
  upgradeBatchNodes,
  validateConnections,
  validateWorkflow,
  workflowSchema,
  workflowReference,
  zodMessage,
  type ChangeNode,
  type FlowEdge,
  type FlowNode,
  type Graph,
  type ParallelAction,
  type TriggerNode,
  type Workflow
} from '../shared/workflow'
import { executeAction } from './actions'
import { collectBatch, type BatchResult } from './batch'
import { watchFiles } from './file-watch'
import { HttpError, pollHttp, samePollValue, tally, type AiOptions, type Fetch } from './network'
import { Storage, type QueuedTask, type State } from './storage'
import {
  preserveCallerEntries,
  subWorkflowReferences,
  validateInputs,
  workflowContract,
  workflowDependencies
} from './sub-workflows'
import type { SystemEventSource } from './windows-events'

type Schedule = {
  flowId: string
  entryNodeId: string
  controller: AbortController
  config: string
  system: boolean
  timer?: ReturnType<typeof setTimeout>
}
type Job = QueuedTask & { durable?: boolean }
type Active = { controller: AbortController; done: Promise<void> }
type Sample = (state: State) => { payload: unknown } | undefined
type Observation =
  | { type: 'ip'; sample: IpSample }
  | { type: 'httpPoll'; value: unknown }
  | { type: 'valueChange'; fingerprint: string; value: unknown }
type CallOrigin = { anchor: string; fingerprint: string }
type CallScope = CallOrigin & { path: string }
type CalledBaseline = CallOrigin & { value: unknown }

// 持久队列按流程的待处理任务上限,防止高频触发时无限堆积写满磁盘。
const queueLimit = 50

function jobEntry(job: QueuedTask) {
  const entry = executionEntry(job.flow, job.entryNodeId)
  return entry && (job.source === 'manual' || job.source === 'preview' || isTrigger(entry)) ? entry : undefined
}

function manualPayload(entry: FlowNode, inputs: Record<string, unknown>): unknown {
  const triggeredAt = new Date().toISOString()
  switch (entry.type) {
    case 'input':
      return inputs
    case 'fileWatch':
      return { event: 'manual', triggeredAt, path: entry.path, isDirectory: entry.target === 'directory' }
    case 'system':
      return { event: 'manual', triggeredAt, state: null, appId: null }
    default:
      return { triggeredAt }
  }
}

function triggerConfig(node: TriggerNode): string {
  const { x: _x, y: _y, name: _name, ...config } = node
  return JSON.stringify(config)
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
      const reference = workflowReference(item)
      const child = reference && byId.get(reference.workflowId)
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

function minuteKey(date: Date): string {
  const pad = (number: number) => String(number).padStart(2, '0')
  return (
    [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-') +
    'T' +
    pad(date.getHours()) +
    ':' +
    pad(date.getMinutes())
  )
}

function historySnapshot(flow: Workflow): Workflow {
  return { ...flow, nodes: flow.nodes.map(historyNode) }
}

function historyNode(node: FlowNode): FlowNode {
  switch (node.type) {
    case 'http':
      return { ...node, url: '', headers: [], body: '', ...(node.items === undefined ? {} : { items: '' }) }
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
    case 'parallel': {
      const target = node.target
      if (target?.kind === 'node') {
        const config = nodeConfig(historyNode({ ...target.config, id: node.id, x: 0, y: 0 })) as ParallelAction
        return { ...node, items: '', target: { ...target, config } }
      }
      return { ...node, items: '', target: target && { ...target, args: {} } }
    }
    case 'extract':
      return { ...node, value: '', mode: '', selector: '', ...(node.batch ? { batch: { items: '' } } : {}) }
    case 'valueChange':
      return { ...node, value: '' }
    default:
      return node
  }
}

function historyOutput(node: FlowNode, output: unknown): unknown {
  switch (node.type) {
    case 'http':
      if (node.items !== undefined) return batchHistory(output)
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
      return undefined
    case 'extract':
      return node.batch ? batchHistory(output) : undefined
    case 'call':
      return { fields: Object.keys(output as object) }
    case 'parallel':
      return { count: (output as { results: unknown[] }).results.length }
    case 'valueChange':
      return { changed: (output as { changed: boolean }).changed }
    default:
      return output
  }
}

function batchHistory(output: unknown) {
  const { results } = output as { results: BatchResult[] }
  return {
    results: results.map(({ index, error }) => ({ index, ...(error === undefined ? { success: true } : { error }) }))
  }
}

export class Engine {
  private readonly schedules = new Map<string, Schedule>()
  private readonly busy = new Map<string, Active>()
  private readonly ready = new Map<string, Job>()
  private readonly admissions = new Map<string, Promise<unknown>>()
  private readonly sources = new Set<Promise<unknown>>()
  private readonly abort = new AbortController()
  private suspended = false

  constructor(
    private readonly store: Storage,
    private readonly fetcher: Fetch = fetch,
    private readonly report: (message: string) => void = console.error,
    private readonly showNotification: (title: string, body: string) => void = () => {
      throw new Error('系统通知不可用')
    },
    private readonly ai: () => AiOptions = () => {
      throw new Error('请先配置 AI 服务')
    },
    private readonly system?: SystemEventSource
  ) {}

  start(): void {
    if (this.abort.signal.aborted) return
    this.suspended = false
    for (const flow of this.store.state.workflows) {
      this.schedule(flow)
      this.pump(flow.id)
    }
  }

  stop(): void {
    this.suspended = true
    for (const [id, schedule] of this.schedules) {
      if (!schedule.system) this.unschedule(id)
    }
  }

  shutdown(): void {
    this.stop()
    for (const id of this.schedules.keys()) this.unschedule(id)
    this.abort.abort('shutdown')
    for (const active of this.busy.values()) active.controller.abort('shutdown')
  }

  async drain(): Promise<void> {
    do {
      await Promise.allSettled(
        [...this.busy.values()]
          .map((active) => active.done)
          .concat([...this.admissions.values(), ...this.sources].map((task) => task.then(() => {})))
      )
    } while (this.busy.size || this.admissions.size || this.sources.size)
    await this.store.flush()
  }

  private observe(task: Promise<unknown>): void {
    this.sources.add(task)
    void task
      .catch((error: Error) => {
        if (!this.abort.signal.aborted) this.report(error.message)
      })
      .finally(() => this.sources.delete(task))
  }

  private unschedule(id: string): void {
    const schedule = this.schedules.get(id)
    if (!schedule) return
    this.schedules.delete(id)
    schedule.controller.abort()
    clearTimeout(schedule.timer)
  }

  private schedule(flow: Workflow): void {
    const triggers = flow.enabled ? flow.nodes.filter(isTrigger).filter((node) => node.type !== 'manual') : []
    const current = new Map(triggers.map((trigger) => [changeKey(flow.id, trigger.id), trigger]))
    for (const [key, schedule] of this.schedules) {
      if (schedule.flowId !== flow.id) continue
      const trigger = current.get(key)
      if (!trigger || triggerConfig(trigger) !== schedule.config) this.unschedule(key)
    }
    if (this.suspended || this.abort.signal.aborted) return
    for (const [key, trigger] of current) {
      if (!this.schedules.has(key)) this.scheduleTrigger(flow.id, trigger)
    }
  }

  private scheduleTrigger(id: string, trigger: Exclude<TriggerNode, { type: 'manual' }>): void {
    const scheduleKey = changeKey(id, trigger.id)
    const schedule: Schedule = {
      flowId: id,
      entryNodeId: trigger.id,
      controller: new AbortController(),
      config: triggerConfig(trigger),
      system: trigger.type === 'system'
    }
    this.schedules.set(scheduleKey, schedule)
    const { signal } = schedule.controller
    const submit = (sample: Sample) => this.admit(id, sample, { schedule })
    if (trigger.type === 'fileWatch') {
      watchFiles(trigger, signal, (payload) => this.observe(submit(() => ({ payload }))), this.report)
      return
    }
    if (trigger.type === 'system') {
      if (!this.system) this.report('Windows 本机事件不可用')
      this.system?.subscribe(signal, (event) => {
        if (trigger.events.includes(event.event)) this.observe(submit(() => ({ payload: event })))
      })
      return
    }
    let previousTime = new Date()
    let lastError = ''
    // 提交失败待重试的 clock 分钟键;clockDates 的持久去重保证重试不会双触发。
    let pendingClock: string | undefined
    const delay = trigger.clock ? 1000 : trigger.seconds * 1000
    const tick = async () => {
      if (signal.aborted) return
      try {
        const now = new Date()
        const clock = trigger.clock
        const key = minuteKey(now)
        const elapsed = now.getTime() - previousTime.getTime()
        if (pendingClock && pendingClock !== key) pendingClock = undefined
        const due =
          !clock ||
          pendingClock === key ||
          (elapsed > 0 &&
            elapsed <= 5000 &&
            key !== minuteKey(previousTime) &&
            key.endsWith('T' + clock.time) &&
            (!clock.days || clock.days.includes(now.getDay())))
        previousTime = now
        if (due) {
          try {
            await submit((state) => {
              if (clock) {
                const dates = Object.hasOwn(state.clockDates, scheduleKey) ? state.clockDates[scheduleKey] : []
                if (dates.includes(key)) return
                state.clockDates = { ...state.clockDates, [scheduleKey]: [...dates, key] }
              }
              return { payload: { triggeredAt: now.toISOString() } }
            })
            pendingClock = undefined
          } catch (error) {
            // 提交失败时记住该分钟,下一 tick 同分钟内重试,避免定时事件静默丢失。
            pendingClock = key
            throw error
          }
        }
        lastError = ''
      } catch (error) {
        const message = (error as Error).message
        if (!signal.aborted && lastError !== message) this.report(message)
        lastError = message
      } finally {
        if (!signal.aborted) schedule.timer = setTimeout(() => this.observe(tick()), delay)
      }
    }
    schedule.timer = setTimeout(() => this.observe(tick()), delay)
  }

  async save(input: Workflow): Promise<void> {
    // schema 拒绝时转译为中文摘要,避免渲染层 toast 弹出 zod 英文 dump。
    let flow: Workflow
    try {
      flow = workflowSchema.parse({ ...input, enabled: false })
      upgradeBatchNodes(flow)
    } catch (error) {
      throw new Error('流程配置无效：' + zodMessage(error))
    }
    if (builtinWorkflow(flow.id)) throw new Error('内置工作流为只读')
    await this.store.change((draft) => {
      const previous = draft.workflows.find((item) => item.id === flow.id)
      flow.enabled = previous?.enabled ?? false
      if (flow.enabled && !flow.nodes.some(isTrigger)) throw new Error('请先停用流程，再移除触发器')
      const referenced = draft.workflows.some((item) =>
        subWorkflowReferences(item).some((node) => node.workflowId === flow.id)
      )
      const error = flow.enabled || referenced ? validateWorkflow(flow) : validateConnections(flow)
      if (error) throw new Error(error)
      if (referenced && previous && workflowContract(previous) !== workflowContract(flow))
        throw new Error('该子工作流仍被引用，不能修改输入输出契约')
      preserveCallerEntries(flow, previous, draft.workflows)
      workflowDependencies(flow, draft.workflows, !flow.enabled && !referenced)
      const timers = new Set(flow.nodes.filter((node) => node.type === 'interval').map(({ id }) => id))
      for (const node of previous?.nodes ?? []) {
        if (node.type === 'interval' && !timers.has(node.id)) delete draft.clockDates[changeKey(flow.id, node.id)]
      }
      const currentChecks = new Map(flow.nodes.filter(isChangeNode).map((node) => [node.id, node]))
      for (const node of previous?.nodes.filter(isChangeNode) ?? []) {
        const current = currentChecks.get(node.id)
        if (current?.type === node.type && changeConfig(current) === changeConfig(node)) continue
        const key = changeKey(flow.id, node.id)
        delete draft.baselines[key]
        delete draft.samples[key]
        delete draft.pollBaselines[key]
      }
      if (previous) draft.workflows[draft.workflows.indexOf(previous)] = flow
      else draft.workflows.push(flow)
    })
    const current = this.store.state.workflows.find(({ id }) => id === flow.id)
    if (current) this.schedule(current)
  }

  async enable(id: string, enabled: boolean): Promise<void> {
    await this.store.change((draft) => {
      const flow = draft.workflows.find((item) => item.id === id)
      if (!flow) throw new Error('流程不存在')
      if (enabled) {
        if (!flow.nodes.some(isTrigger)) throw new Error('启用前请添加触发器')
        const error = validateWorkflow(flow)
        if (error) throw new Error(error)
        workflowDependencies(flow, draft.workflows)
      }
      flow.enabled = enabled
    })
    const current = this.store.state.workflows.find((flow) => flow.id === id)
    if (!current) return
    this.schedule(current)
    if (current.enabled) this.pump(id)
    else if (!this.ready.get(id)?.allowDisabled) this.ready.delete(id)
  }

  async remove(id: string): Promise<void> {
    if (builtinWorkflow(id)) throw new Error('内置工作流为只读')
    await this.store.change((draft) => {
      if (draft.workflows.find((item) => item.id === id)?.enabled || this.busy.has(id) || this.ready.has(id)) {
        throw new Error('请停用流程并等待当前执行结束')
      }
      const flow = draft.workflows.find((item) => item.id === id)
      if (draft.workflows.some((item) => subWorkflowReferences(item).some((node) => node.workflowId === id)))
        throw new Error('该子工作流仍被其他流程引用')
      draft.workflows = draft.workflows.filter((item) => item.id !== id)
      draft.queue = draft.queue.filter((item) => item.flow.id !== id)
      delete draft.baselines[id]
      delete draft.samples[id]
      delete draft.pollBaselines[id]
      for (const key of Object.keys(draft.pollBaselines)) {
        if (key.startsWith(`${id}.call.`)) delete draft.pollBaselines[key]
      }
      for (const node of flow?.nodes.filter(isChangeNode) ?? []) {
        const key = changeKey(id, node.id)
        delete draft.baselines[key]
        delete draft.samples[key]
        delete draft.pollBaselines[key]
      }
      delete draft.clockDates[id]
      for (const key of Object.keys(draft.clockDates)) {
        if (key.startsWith(`${id}.`)) delete draft.clockDates[key]
      }
    })
  }

  async run(
    id: string,
    draft?: Graph,
    intent: 'saved' | 'preview' | 'legacy' = 'legacy',
    inputs: Record<string, unknown> = {},
    entryNodeId?: string
  ): Promise<void> {
    const saved = this.store.state.workflows.find((item) => item.id === id)
    if (!saved) throw new Error('流程不存在')
    const preview = draft !== undefined
    // 试跑草稿 schema 拒绝时同样转译,避免渲染层 toast 弹出 zod 英文 dump。
    let flow: Workflow = saved
    if (preview) {
      try {
        flow = { ...graphSchema.parse(draft), id, enabled: false }
        upgradeBatchNodes(flow)
      } catch (error) {
        throw new Error('流程配置无效：' + zodMessage(error))
      }
    }
    const error = validateWorkflow(flow)
    if (error) throw new Error(error)
    const entry = executionEntry(flow, entryNodeId)
    if (!entry) throw new Error('请选择本次运行的有效入口')
    if (intent === 'legacy' && !preview && isTrigger(entry) && !saved.enabled) throw new Error('请先启用流程')
    if (preview && saved.enabled) throw new Error('请先停用流程')
    if ((preview || (saved.busyPolicy ?? 'skip') === 'skip') && (this.busy.has(id) || this.ready.has(id))) {
      throw new Error('流程正在执行')
    }
    validateInputs(flow, inputs)
    const sample: Sample = () => ({ payload: manualPayload(entry, inputs) })
    const result = await this.admit(id, sample, { flow, manual: true, preview, entryNodeId: entry.id })
    if (intent !== 'saved' || (saved.busyPolicy ?? 'skip') === 'skip') await result?.done
  }

  private admit(
    id: string,
    sample: Sample,
    options: {
      schedule?: Schedule
      entryNodeId?: string
      flow?: Workflow
      manual?: boolean
      preview?: boolean
    }
  ): Promise<{ done: Promise<void> } | undefined> {
    const occupiedOnArrival = this.busy.has(id) || this.ready.has(id)
    const before = this.admissions.get(id)
    const admission = Promise.resolve(before)
      .catch(() => {})
      .then(async () => {
        let job: Job | undefined
        let replace = false
        await this.store.change((state) => {
          if (this.abort.signal.aborted) return
          const current = state.workflows.find((flow) => flow.id === id)
          if (!current || (!options.manual && !current.enabled)) return
          const schedule = options.schedule
          const entryNodeId = schedule?.entryNodeId ?? options.entryNodeId
          if (schedule) {
            if (this.schedules.get(changeKey(id, schedule.entryNodeId)) !== schedule) return
            const trigger = current.nodes.find((node) => node.id === entryNodeId)
            if (!trigger || !isTrigger(trigger) || triggerConfig(trigger) !== schedule.config) return
          }
          const flow = options.flow ?? current
          const policy = options.preview ? 'skip' : (current.busyPolicy ?? 'skip')
          const queued = state.queue.filter((item) => item.flow.id === id && jobEntry(item))
          const busy =
            this.busy.has(id) ||
            this.ready.has(id) ||
            (policy === 'skip' && occupiedOnArrival) ||
            queued.some((item) => current.enabled || item.allowDisabled)
          if (options.manual && busy && policy === 'skip') throw new Error('流程正在执行')
          const event = sample(state)
          if (!event || (busy && policy === 'skip')) return
          if (policy === 'queue' && queued.length >= queueLimit) {
            // 自动事件按 skip 语义丢弃,手动运行明确报错,避免队列无限增长。
            if (options.manual) throw new Error('排队任务已达上限')
            return
          }
          job = {
            id: randomUUID(),
            flow: structuredClone(flow),
            dependencies: structuredClone(workflowDependencies(flow, state.workflows)),
            payload: event.payload,
            entryNodeId,
            source: options.preview ? 'preview' : options.manual ? 'manual' : 'automatic',
            allowDisabled: Boolean(options.manual && !current.enabled)
          }
          if (policy === 'queue') {
            state.queue.push(job)
            job = { ...job, durable: true }
          } else {
            replace = policy === 'latest' && busy
          }
        })
        if (!job || this.abort.signal.aborted) return
        const current = this.store.state.workflows.find((flow) => flow.id === id)
        if (!current) return
        if (!job.durable) {
          if (!job.allowDisabled && !current.enabled) return
          this.ready.set(id, job)
        }
        if (replace) this.busy.get(id)?.controller.abort('latest')
        const active = this.pump(id)
        if (active?.id === job.id) return { done: active.done }
      })
      .finally(() => {
        if (this.admissions.get(id) === admission) this.admissions.delete(id)
      })
    this.admissions.set(id, admission)
    return admission
  }

  private pump(id: string): { id: string; done: Promise<void> } | undefined {
    if (this.abort.signal.aborted || this.busy.has(id)) return
    const flow = this.store.state.workflows.find((item) => item.id === id)
    if (!flow) return
    const eligible = (item: Job) => jobEntry(item) && (item.allowDisabled || (flow.enabled && !this.suspended))
    const ready = this.ready.get(id)
    const job =
      ready && eligible(ready)
        ? ready
        : this.store.state.queue.find((item) => item.flow.id === id && !item.runId && eligible(item))
    if (!job) return
    if (job === ready) this.ready.delete(id)
    const controller = new AbortController()
    const done = Promise.resolve()
      .then(() => this.execute(job, controller.signal, job !== ready))
      .finally(() => {
        this.busy.delete(id)
      })
    this.busy.set(id, { controller, done })
    // 执行异常(如步骤记录写盘失败)后也要继续泵送,否则持久队列停摆。
    void done.then(
      () => this.pump(id),
      (error: Error) => {
        this.report(error.message)
        this.pump(id)
      }
    )
    return { id: job.id, done }
  }

  private async execute(job: Job, signal: AbortSignal, durable: boolean): Promise<void> {
    const { flow, payload } = job
    const trigger = jobEntry(job)
    if (!trigger) throw new Error('请添加处理节点')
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
    const started = await this.store.change((draft) => {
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
    if (!started) return

    const dependencies = job.dependencies ?? []
    const byId = new Map(dependencies.map((child) => [child.id, child]))
    const services = { fetcher: this.fetcher, ai: this.ai, notify: this.showNotification }
    const observations = new Map<ChangeNode, Observation>()
    const calledBaselines = new Map<string, CalledBaseline>()
    const runWithRetry = async (
      node: FlowNode,
      step: RunStep & { attempts: number },
      runAction: () => Promise<unknown>
    ): Promise<unknown> => {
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
    const observeChange = async (
      node: ChangeNode,
      step: RunStep,
      outputs: Record<string, unknown>,
      call?: CallScope,
      changes = calledBaselines
    ) => {
      const state = this.store.state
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
      if (node.type === 'ip') {
        // 旧节点保留字段和基线，查询由同一份内置工作流执行。
        const query = createPublicIpQuery(node.sites)
        const result = await executeGraph(query, executionEntry(query)!, {}, async () => {})
        signal.throwIfAborted()
        const rows = readField(result.outputs, 'extract.results') as BatchResult[] | undefined
        const results: SiteResult[] = node.sites.map(({ id }, index) => {
          const row = rows?.[index]
          return row?.error === undefined && row?.value
            ? { id, ip: (row.value as { ip: string }).ip }
            : { id, error: row?.error ?? result.error ?? '未取得站点结果' }
        })
        const previousIp =
          (call ? (knownCalled ? (called.value as string) : null) : matches ? state.baselines[key] : undefined) ?? null
        const sample = tally(results, previousIp, new Date().toISOString())
        if (!call || sample.winnerIp) remember({ type: 'ip', sample }, sample.winnerIp)
        if (!sample.winnerIp) throw new Error('未能确定公网 IPv4')
        return { ...sample, changed: previousIp !== null && previousIp !== sample.winnerIp }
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
      const reading = await pollHttp(node, this.fetcher, signal)
      signal.throwIfAborted()
      const known = call ? knownCalled : matches && Object.hasOwn(state.pollBaselines, key)
      const previous = known ? (call ? called?.value : state.pollBaselines[key]) : null
      remember({ type: 'httpPoll', value: reading.value }, reading.value)
      return { ...reading, previous, changed: known && !samePollValue(previous, reading.value) }
    }
    const executeGraph = async (
      graph: Workflow,
      entry: FlowNode,
      input: unknown,
      recordStep: (step: RunStep, edge?: FlowEdge) => Promise<void>,
      scope?: CallScope,
      changes = calledBaselines
    ): Promise<{ error?: string; value?: Record<string, unknown>; outputs: Record<string, unknown> }> => {
      const nodes = new Map(graph.nodes.map((node) => [node.id, node]))
      const outgoing = new Map<string, FlowEdge[]>()
      for (const edge of graph.edges) {
        const edges = outgoing.get(edge.from)
        if (edges) edges.push(edge)
        else outgoing.set(edge.from, [edge])
      }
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
        const entry = executionEntry(target, entryNodeId)
        if (!entry) throw new Error('子工作流缺少有效入口')
        const call: RunCall = { workflow: historySnapshot(target), entryNodeId: entry.id, item, steps: [], edges: [] }
        const calls = (step.calls ??= [])
        calls.push(call)
        const childChanges = new Map<string, CalledBaseline>()
        const result = await executeGraph(
          target,
          entry,
          manualPayload(entry, values),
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
      const executeCall = async (node: Extract<FlowNode, { type: 'call' | 'parallel' }>, step: RunStep) => {
        if (node.type === 'parallel' && node.target?.kind === 'node') {
          const items = renderExpression(node.items, outputs)
          if (!Array.isArray(items)) throw new Error('并行遍历需要数组')
          const action = { ...node.target.config, id: node.id, x: 0, y: 0 }
          const iterations = (step.iterations ??= [])
          const results = await collectBatch(items, signal, async (item, index) => {
            const trace = {
              nodeId: action.id,
              type: action.type,
              attempts: 0,
              startedAt: new Date().toISOString()
            } satisfies RunStep
            const result: RunStep & { attempts: number } = trace
            const scoped = { ...outputs, [batchScope]: { item } }
            iterations.push({ index, step: result })
            try {
              const value = await runWithRetry(action, result, () =>
                executeAction(action, scoped, signal, services, result)
              )
              result.output = historyOutput(action, value)
              return value
            } catch (error) {
              result.error = error instanceof Error ? error.message : String(error)
              throw error
            } finally {
              result.finishedAt = new Date().toISOString()
            }
          })
          return { results }
        }
        const reference = workflowReference(node)
        const target = reference && byId.get(reference.workflowId)
        if (!target || !reference) throw new Error('任务快照缺少子工作流')
        const origin = scope ?? { anchor: node.id, fingerprint: valueFingerprint(flow, node, dependencies) }
        const path = scope ? `${scope.path}.${node.id}` : node.id
        if (node.type === 'call') {
          const values = Object.fromEntries(
            Object.entries(node.args).map(([key, expression]) => [key, renderExpression(expression, outputs)])
          )
          return invoke(target, reference.entryNodeId, values, step, { ...origin, path })
        }
        const items = renderExpression(node.items, outputs)
        if (!Array.isArray(items)) throw new Error('并行遍历需要数组')
        const receivesItem = Boolean(inputOf(target)?.fields.length)
        const results = await collectBatch(items, signal, (item, index) => {
          const scoped = { ...outputs, [batchScope]: { item } }
          const values = reference.args
            ? Object.fromEntries(
                Object.entries(reference.args).map(([key, expression]) => [key, renderExpression(expression, scoped)])
              )
            : receivesItem
              ? { item }
              : {}
          return invoke(
            target,
            reference.entryNodeId,
            values,
            step,
            { ...origin, path: `${path}.item-${index}` },
            index
          )
        })
        return { results }
      }
      const executeNode = async (node: FlowNode, incoming?: FlowEdge): Promise<void> => {
        if (signal.aborted || graphError !== undefined) return
        const step: RunStep & { attempts: number } = {
          nodeId: node.id,
          type: node.type,
          startedAt: new Date().toISOString(),
          attempts: 0
        }
        let port: FlowEdge['port'] = 'next'
        const edges = outgoing.get(node.id) ?? []
        let output: unknown
        try {
          if (isTrigger(node) || node.type === 'input') {
            output = input
            step.attempts = 1
          } else {
            output = await runWithRetry(node, step, async () => {
              if (isChangeNode(node)) return observeChange(node, step, outputs, scope, changes)
              if (node.type === 'call' || node.type === 'parallel') return executeCall(node, step)
              if (node.type === 'http' && node.items !== undefined) {
                const legacy = upgradeBatchHttp(nodeConfig(node))!
                return executeCall({ ...legacy, id: node.id, x: node.x, y: node.y }, step)
              }
              return executeAction(node, outputs, signal, services, step)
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
            if (!edges.some((edge) => edge.port === 'error')) graphError ??= step.error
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
        outputs[node.id] = output
        await recordStep(step, incoming)
        if (signal.aborted || graphError !== undefined) return
        const branches = await Promise.allSettled(
          edges.filter((edge) => edge.port === port).map((edge) => executeNode(nodes.get(edge.to)!, edge))
        )
        const rejected = branches.find((result) => result.status === 'rejected')
        if (rejected) throw rejected.reason
      }
      await executeNode(entry)
      const output = outputOf(graph)
      if (graphError !== undefined || signal.aborted) return { error: graphError, outputs }
      if (!output || Object.keys(output.fields).length === 0) return { value: {}, outputs }
      const value = outputs[output.id] as Record<string, unknown> | undefined
      if (!value) {
        if (!scope && executionEntries(graph).length > 1 && !upstreamOf(graph, output.id).includes(entry))
          return { value: {}, outputs }
        const error = '子工作流未到达输出节点'
        await recordStep({ nodeId: output.id, type: output.type, error })
        return { error, outputs }
      }
      return { value, outputs }
    }

    let failed = false
    try {
      const result = await executeGraph(flow, trigger, payload, async (step, incoming) => {
        await this.store.change((draft) => {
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
      await this.store.change((draft) => {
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
          const current = draft.workflows.find((item) => item.id === flow.id)
          const live = [...draft.workflows, ...dependencies.flatMap((child) => builtinWorkflow(child.id) ?? [])]
          if (record.status === 'success' && current) {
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
            if (!matchesChangeConfig(current, node)) continue
            const key = changeKey(flow.id, node.id)
            if (observation.type === 'ip') {
              draft.samples[key] = observation.sample
              if (record.status === 'success' && observation.sample.winnerIp)
                draft.baselines[key] = observation.sample.winnerIp
            } else if (record.status === 'success' && observation.type === 'valueChange' && current) {
              if (observation.fingerprint === valueFingerprint(current, node, live)) {
                draft.pollBaselines[key] = { fingerprint: observation.fingerprint, value: observation.value }
              }
            } else if (record.status === 'success' && observation.type === 'httpPoll') {
              draft.pollBaselines[key] = observation.value
            }
          }
        }
        const queued = draft.queue.find((item) => item.id === job.id)
        if (queued && record.status === 'interrupted') delete queued.runId
        else if (queued) draft.queue = draft.queue.filter((item) => item.id !== job.id)
        draft.runs = draft.runs.filter((item, index) => index < 100 || item.status === 'running')
      })
    }
  }
}
