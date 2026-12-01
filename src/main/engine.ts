import { randomUUID } from 'node:crypto'
import { builtinWorkflow } from '../shared/builtin-workflows'
import {
  changeConfig,
  changeKey,
  executionEntry,
  graphSchema,
  isChangeNode,
  isTrigger,
  validateConnections,
  validateWorkflow,
  workflowSchema,
  zodMessage,
  type Graph,
  type TriggerNode,
  type Workflow
} from '../shared/workflow'
import { watchFiles } from './file-watch'
import type { AiOptions, Fetch } from './network'
import { executeJob, manualPayload } from './runner'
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

// 持久队列按流程的待处理任务上限,防止高频触发时无限堆积写满磁盘。
const queueLimit = 50

function jobEntry(job: QueuedTask) {
  const entry = executionEntry(job.flow, job.entryNodeId)
  return entry && (job.source === 'manual' || job.source === 'preview' || isTrigger(entry)) ? entry : undefined
}

function triggerConfig(node: TriggerNode): string {
  const { x: _x, y: _y, name: _name, ...config } = node
  return JSON.stringify(config)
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
        delete draft.pollBaselines[changeKey(flow.id, node.id)]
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
      for (const key of Object.keys(draft.pollBaselines)) {
        if (key.startsWith(`${id}.call.`)) delete draft.pollBaselines[key]
      }
      for (const node of flow?.nodes.filter(isChangeNode) ?? []) {
        delete draft.pollBaselines[changeKey(id, node.id)]
      }
      for (const key of Object.keys(draft.clockDates)) {
        if (key.startsWith(`${id}.`)) delete draft.clockDates[key]
      }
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
    const saved = this.store.state.workflows.find((item) => item.id === id)
    if (!saved) throw new Error('流程不存在')
    const preview = draft !== undefined
    // 试跑草稿 schema 拒绝时同样转译,避免渲染层 toast 弹出 zod 英文 dump。
    let flow: Workflow = saved
    if (preview) {
      try {
        flow = { ...graphSchema.parse(draft), id, enabled: false }
      } catch (error) {
        throw new Error('流程配置无效：' + zodMessage(error))
      }
    }
    const error = validateWorkflow(flow)
    if (error) throw new Error(error)
    const entry = executionEntry(flow, entryNodeId)
    if (!entry) throw new Error('请选择本次运行的有效入口')
    if (preview && saved.enabled) throw new Error('请先停用流程')
    if ((preview || (saved.busyPolicy ?? 'skip') === 'skip') && (this.busy.has(id) || this.ready.has(id))) {
      throw new Error('流程正在执行')
    }
    validateInputs(flow, inputs)
    const sample: Sample = () => ({ payload: manualPayload(entry, inputs) })
    const result = await this.admit(id, sample, { flow, manual: true, preview, entryNodeId: entry.id })
    if (waitForCompletion && (intent !== 'saved' || (saved.busyPolicy ?? 'skip') === 'skip')) await result?.done
    else await result?.started
    return result?.taskId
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
  ): Promise<{ taskId: string; started?: Promise<void>; done?: Promise<void> } | undefined> {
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
          if (!entryNodeId) return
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
        if (active?.id === job.id) return { taskId: job.id, started: active.started, done: active.done }
        return { taskId: job.id }
      })
      .finally(() => {
        if (this.admissions.get(id) === admission) this.admissions.delete(id)
      })
    this.admissions.set(id, admission)
    return admission
  }

  private pump(id: string): { id: string; started: Promise<void>; done: Promise<void> } | undefined {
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
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const done = Promise.resolve()
      .then(() => {
        const trigger = jobEntry(job)
        if (!trigger) throw new Error('请添加处理节点')
        return executeJob({
          job,
          trigger,
          durable: job !== ready,
          store: this.store,
          services: { fetcher: this.fetcher, ai: this.ai, notify: this.showNotification },
          signal: controller.signal,
          onStarted: markStarted
        })
      })
      .finally(() => {
        markStarted()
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
    return { id: job.id, started, done }
  }
}
