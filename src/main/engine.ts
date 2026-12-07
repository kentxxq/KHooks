import { randomUUID } from 'node:crypto'
import { builtinWorkflow } from '../shared/builtin-workflows'
import {
  changeConfig,
  changeKey,
  executionEntries,
  executionEntry,
  graphSchema,
  inputOf,
  isChangeNode,
  isTrigger,
  outputOf,
  validateConnections,
  validateWorkflow,
  workflowSchema,
  type CallNode,
  type Graph,
  type TriggerNode,
  type Workflow
} from '../shared/workflow'
import { watchFiles } from './file-watch'
import type { AiOptions, Fetch } from './network'
import { executeCandidate, executeJob, manualPayload, type ObserveStep } from './runner'
import { Storage, type QueuedTask, type State } from './storage'
import { parseSchema, validateInputs } from './utils'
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
type Sample = (state: State) => { payload: unknown } | undefined

// 持久队列按流程的待处理任务上限,防止高频触发时无限堆积写满磁盘。
const queueLimit = 50
const callNodes = (flow: Workflow): CallNode[] => flow.nodes.filter((n): n is CallNode => n.type === 'call')
const isReferenced = (id: string, list: Workflow[]) =>
  list.some((item) => callNodes(item).some((n) => n.workflowId === id))
const jobEntry = (job: QueuedTask) => {
  const entry = executionEntry(job.flow, job.entryNodeId)
  return entry && (job.source === 'manual' || job.source === 'preview' || isTrigger(entry)) ? entry : undefined
}
const triggerConfig = (node: TriggerNode) => {
  const { x: _x, y: _y, name: _name, ...config } = node
  return JSON.stringify(config)
}
const pad2 = (n: number) => String(n).padStart(2, '0')
const minuteKey = (d: Date) =>
  `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
const workflowContract = (flow: Workflow) =>
  JSON.stringify([
    (inputOf(flow)?.fields ?? []).map(({ key, type }) => `${key}:${type}`).sort(),
    Object.keys(outputOf(flow)?.fields ?? {}).sort()
  ])

function preserveCallerEntries(flow: Workflow, previous: Workflow | undefined, workflows: Workflow[]): void {
  if (!previous) return
  const oldEntry = executionEntry(previous)
  const multi = executionEntries(flow).length > 1
  for (const node of workflows.flatMap(callNodes)) {
    if (node.workflowId !== flow.id) continue
    if (node.entryNodeId !== undefined) {
      if (!executionEntry(flow, node.entryNodeId)) throw new Error('该入口仍被子工作流调用，请先更新调用方')
    } else if (multi) {
      if (!oldEntry || !isTrigger(oldEntry) || !executionEntry(flow, oldEntry.id))
        throw new Error('原入口仍被子工作流调用，请保留该入口')
      node.entryNodeId = oldEntry.id
    }
  }
}

function workflowDependencies(flow: Workflow, workflows: Workflow[], draft = false): Workflow[] {
  const available = new Map(workflows.map((c) => [c.id, c])).set(flow.id, flow)
  const visited = new Map<string, Workflow>()
  const path = new Set([flow.id])
  function visit(parent: Workflow): void {
    for (const node of callNodes(parent)) {
      if (draft && parent === flow && !node.workflowId) continue
      if (path.has(node.workflowId)) throw new Error('子工作流调用不能形成环路')
      const child = builtinWorkflow(node.workflowId) ?? available.get(node.workflowId)
      if (!child) throw new Error('找不到被调用的工作流')
      if (!executionEntry(child, node.entryNodeId)) throw new Error(`请选择「${child.name}」的有效入口`)
      const expected = (inputOf(child)?.fields ?? []).map((f) => f.key)
      if (
        !(
          (draft && parent === flow) ||
          (expected.length === Object.keys(node.args).length && expected.every((k) => Object.hasOwn(node.args, k)))
        )
      )
        throw new Error('子工作流调用参数与输入定义不一致')
      if (visited.has(child.id)) continue
      const error = validateWorkflow(child)
      if (error) throw new Error(`${child.name}配置无效：${error}`)
      path.add(child.id)
      visit(child)
      path.delete(child.id)
      visited.set(child.id, child)
    }
  }
  visit(flow)
  return [...visited.values()]
}

export class Engine {
  private readonly schedules = new Map<string, Schedule>()
  private readonly busy = new Map<string, { controller: AbortController; done: Promise<void> }>()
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

  private findFlow(id: string, list = this.store.state.workflows) {
    return list.find((item) => item.id === id)
  }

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
    for (const [id, s] of this.schedules) if (!s.system) this.unschedule(id)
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
          .map((a) => a.done)
          .concat([...this.admissions.values(), ...this.sources].map((t) => t.then(() => {})))
      )
    } while (this.busy.size || this.admissions.size || this.sources.size)
    await this.store.flush()
  }

  private observe(task: Promise<unknown>): void {
    this.sources.add(task)
    void task
      .catch((e: Error) => {
        if (!this.abort.signal.aborted) this.report(e.message)
      })
      .finally(() => this.sources.delete(task))
  }

  private unschedule(id: string): void {
    const s = this.schedules.get(id)
    if (!s) return
    this.schedules.delete(id)
    s.controller.abort()
    clearTimeout(s.timer)
  }

  private schedule(flow: Workflow): void {
    const triggers = flow.enabled ? flow.nodes.filter(isTrigger).filter((n) => n.type !== 'manual') : []
    const current = new Map(triggers.map((t) => [changeKey(flow.id, t.id), t]))
    for (const [key, s] of this.schedules) {
      if (s.flowId !== flow.id) continue
      const trigger = current.get(key)
      if (!trigger || triggerConfig(trigger) !== s.config) this.unschedule(key)
    }
    if (this.suspended || this.abort.signal.aborted) return
    for (const [key, trigger] of current) if (!this.schedules.has(key)) this.scheduleTrigger(flow.id, trigger)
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
    if (trigger.type === 'fileWatch')
      return watchFiles(trigger, signal, (payload) => this.observe(submit(() => ({ payload }))), this.report)
    if (trigger.type === 'system') {
      if (!this.system) this.report('Windows 本机事件不可用')
      this.system?.subscribe(signal, (event) => {
        if (trigger.events.includes(event.event)) this.observe(submit(() => ({ payload: event })))
      })
      return
    }
    let previousTime = new Date()
    let lastError = ''
    let pendingClock: string | undefined
    const delay = trigger.clock ? 1000 : trigger.seconds * 1000
    const nextTick = () => {
      if (!signal.aborted) schedule.timer = setTimeout(() => this.observe(tick()), delay)
    }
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
            key.endsWith(`T${clock.time}`) &&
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
            pendingClock = key
            throw error
          }
        }
        lastError = ''
      } catch (error) {
        const msg = (error as Error).message
        if (!signal.aborted && lastError !== msg) this.report(msg)
        lastError = msg
      } finally {
        nextTick()
      }
    }
    nextTick()
  }

  async save(input: Workflow): Promise<void> {
    const flow = parseSchema(workflowSchema, { ...input, enabled: false }, '流程配置无效：')
    if (builtinWorkflow(flow.id)) throw new Error('内置工作流为只读')
    await this.store.change((draft) => {
      const previous = this.findFlow(flow.id, draft.workflows)
      flow.enabled = previous?.enabled ?? false
      if (flow.enabled && !flow.nodes.some(isTrigger)) throw new Error('请先停用流程，再移除触发器')
      const referenced = isReferenced(flow.id, draft.workflows)
      const error = flow.enabled || referenced ? validateWorkflow(flow) : validateConnections(flow)
      if (error) throw new Error(error)
      if (referenced && previous && workflowContract(previous) !== workflowContract(flow))
        throw new Error('该子工作流仍被引用，不能修改输入输出契约')
      preserveCallerEntries(flow, previous, draft.workflows)
      workflowDependencies(flow, draft.workflows, !flow.enabled && !referenced)
      const timers = new Set(flow.nodes.filter((n) => n.type === 'interval').map(({ id }) => id))
      for (const n of previous?.nodes ?? []) {
        if (n.type === 'interval' && !timers.has(n.id)) delete draft.clockDates[changeKey(flow.id, n.id)]
      }
      const currentChecks = new Map(flow.nodes.filter(isChangeNode).map((n) => [n.id, n]))
      for (const n of previous?.nodes.filter(isChangeNode) ?? []) {
        const cur = currentChecks.get(n.id)
        if (!(cur?.type === n.type && changeConfig(cur) === changeConfig(n)))
          delete draft.pollBaselines[changeKey(flow.id, n.id)]
      }
      if (previous) draft.workflows[draft.workflows.indexOf(previous)] = flow
      else draft.workflows.push(flow)
    })
    const current = this.findFlow(flow.id)
    if (current) this.schedule(current)
  }

  async enable(id: string, enabled: boolean): Promise<void> {
    await this.store.change((draft) => {
      const flow = this.findFlow(id, draft.workflows)
      if (!flow) throw new Error('流程不存在')
      if (enabled) {
        if (!flow.nodes.some(isTrigger)) throw new Error('启用前请添加触发器')
        const error = validateWorkflow(flow)
        if (error) throw new Error(error)
        workflowDependencies(flow, draft.workflows)
      }
      flow.enabled = enabled
    })
    const current = this.findFlow(id)
    if (!current) return
    this.schedule(current)
    if (current.enabled) this.pump(id)
    else if (!this.ready.get(id)?.allowDisabled) this.ready.delete(id)
  }

  async remove(id: string): Promise<void> {
    if (builtinWorkflow(id)) throw new Error('内置工作流为只读')
    await this.store.change((draft) => {
      const flow = this.findFlow(id, draft.workflows)
      if (flow?.enabled || this.busy.has(id) || this.ready.has(id)) throw new Error('请停用流程并等待当前执行结束')
      if (isReferenced(id, draft.workflows)) throw new Error('该子工作流仍被其他流程引用')
      draft.workflows = draft.workflows.filter((item) => item.id !== id)
      draft.queue = draft.queue.filter((item) => item.flow.id !== id)
      for (const record of [draft.pollBaselines, draft.clockDates])
        for (const key of Object.keys(record)) if (key.startsWith(`${id}.`)) delete record[key]
    })
  }

  async run(
    id: string,
    draft?: Graph,
    intent: 'saved' | 'preview' = 'saved',
    inputs: Record<string, unknown> = {},
    entryNodeId?: string,
    waitForCompletion = true
  ): Promise<string | undefined> {
    const saved = this.findFlow(id)
    if (!saved) throw new Error('流程不存在')
    const preview = draft !== undefined
    const flow: Workflow = preview
      ? { ...parseSchema(graphSchema, draft, '流程配置无效：'), id, enabled: false }
      : saved
    const error = validateWorkflow(flow)
    if (error) throw new Error(error)
    const entry = executionEntry(flow, entryNodeId)
    if (!entry) throw new Error('请选择本次运行的有效入口')
    if (preview && saved.enabled) throw new Error('请先停用流程')
    if ((preview || (saved.busyPolicy ?? 'skip') === 'skip') && (this.busy.has(id) || this.ready.has(id)))
      throw new Error('流程正在执行')
    validateInputs(flow, inputs)
    const result = await this.admit(id, () => ({ payload: manualPayload(entry, inputs) }), {
      flow,
      manual: true,
      preview,
      entryNodeId: entry.id
    })
    if (waitForCompletion && (intent !== 'saved' || (saved.busyPolicy ?? 'skip') === 'skip')) await result?.done
    else await result?.started
    return result?.taskId
  }

  async verifyCandidate(
    id: string,
    graph: Graph,
    inputs: Record<string, unknown>,
    entryNodeId: string | undefined,
    observeStep: ObserveStep
  ) {
    this.abort.signal.throwIfAborted()
    const workflows = this.store.state.workflows
    const saved = this.findFlow(id, workflows)
    if (!saved || saved.enabled) throw new Error('请先停用流程')
    const flow: Workflow = { ...graph, id, enabled: false }
    const entry = executionEntry(flow, entryNodeId)
    if (!entry) throw new Error('候选流程缺少选定的运行入口')
    validateInputs(flow, inputs)
    const task = executeCandidate({
      flow,
      entry,
      inputs,
      dependencies: structuredClone(workflowDependencies(flow, workflows)),
      store: this.store,
      fetcher: this.fetcher,
      signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(30000)]),
      observeStep
    })
    this.sources.add(task)
    try {
      return await task
    } finally {
      this.sources.delete(task)
    }
  }

  private admit(
    id: string,
    sample: Sample,
    options: { schedule?: Schedule; entryNodeId?: string; flow?: Workflow; manual?: boolean; preview?: boolean }
  ): Promise<{ taskId: string; started?: Promise<void>; done?: Promise<void> } | undefined> {
    const occupiedOnArrival = this.busy.has(id) || this.ready.has(id)
    const admission = Promise.resolve(this.admissions.get(id))
      .catch(() => {})
      .then(async () => {
        let job: Job | undefined
        let replace = false
        await this.store.change((state) => {
          if (this.abort.signal.aborted) return
          const current = this.findFlow(id, state.workflows)
          if (!current || (!options.manual && !current.enabled)) return
          if (options.preview && current.enabled) throw new Error('请先停用流程')
          const schedule = options.schedule
          const entryNodeId = schedule?.entryNodeId ?? options.entryNodeId
          if (!entryNodeId) return
          if (schedule) {
            if (this.schedules.get(changeKey(id, schedule.entryNodeId)) !== schedule) return
            const trigger = current.nodes.find((n) => n.id === entryNodeId)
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
          } else replace = policy === 'latest' && busy
        })
        if (!job || this.abort.signal.aborted || !this.findFlow(id)) return
        if (!job.durable) {
          if (!job.allowDisabled && !this.findFlow(id)?.enabled) return
          this.ready.set(id, job)
        }
        if (replace) this.busy.get(id)?.controller.abort('latest')
        const active = this.pump(id)
        return active?.id === job.id
          ? { taskId: job.id, started: active.started, done: active.done }
          : { taskId: job.id }
      })
      .finally(() => {
        if (this.admissions.get(id) === admission) this.admissions.delete(id)
      })
    this.admissions.set(id, admission)
    return admission
  }

  private pump(id: string): { id: string; started: Promise<void>; done: Promise<void> } | undefined {
    if (this.abort.signal.aborted || this.busy.has(id)) return
    const flow = this.findFlow(id)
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
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const done = (async () => {
      const trigger = jobEntry(job)
      if (!trigger) throw new Error('请添加处理节点')
      await executeJob({
        job,
        trigger,
        durable: job !== ready,
        store: this.store,
        services: { fetcher: this.fetcher, ai: this.ai, notify: this.showNotification },
        signal: controller.signal,
        onStarted: markStarted
      })
    })().finally(() => {
      markStarted()
      this.busy.delete(id)
    })
    this.busy.set(id, { controller, done })
    void done.then(
      () => this.pump(id),
      (error: Error) => {
        this.report(error.message)
        this.pump(id)
      }
    )
    return { id: job.id, started, done }
  }
}
