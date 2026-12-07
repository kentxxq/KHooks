import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import writeFileAtomic from 'write-file-atomic'
import { z } from 'zod'
import type { Run, RunSource, Theme } from '../shared/ipc'
import { isTrigger, validateWorkflow, workflowSchema, type Workflow } from '../shared/workflow'
import { errorMessage } from './utils'

export type QueuedTask = {
  id: string
  flow: Workflow
  dependencies?: Workflow[]
  payload: unknown
  allowDisabled: boolean
  runId?: string
  source?: RunSource
  entryNodeId: string
}
export type State = {
  version: 2
  theme: Theme
  autoCheckUpdate: boolean
  workflows: Workflow[]
  pollBaselines: Record<string, unknown>
  clockDates: Record<string, string[]>
  queue: QueuedTask[]
  runs: Run[]
  ai: { url: string; model: string; encryptedKey: string }
}

const stateSchema = z.looseObject({
  version: z.literal(2),
  workflows: z.array(z.unknown()),
  runs: z.array(z.looseObject({ status: z.string(), steps: z.array(z.unknown()), edges: z.array(z.unknown()) })),
  pollBaselines: z.record(z.string(), z.unknown()),
  clockDates: z.record(z.string(), z.array(z.unknown())),
  ai: z.looseObject({ url: z.string(), model: z.string(), encryptedKey: z.string() })
})

export class Storage {
  state: State = {
    version: 2,
    theme: 'light',
    autoCheckUpdate: true,
    workflows: [],
    runs: [],
    pollBaselines: {},
    clockDates: {},
    queue: [],
    ai: { url: '', model: '', encryptedKey: '' }
  }
  private pending: Promise<unknown> = Promise.resolve()
  private writesBlocked = false

  constructor(
    private readonly file: string,
    private readonly changed: () => void = () => {},
    private readonly report: (message: string) => void = () => {}
  ) {}

  async open(): Promise<void> {
    try {
      await mkdir(dirname(this.file), { recursive: true })
      await this.load()
    } catch {
      const backup = `${this.file}.${randomUUID()}.bak`
      try {
        if (!(await lstat(this.file)).isFile()) throw new Error('本地数据路径不是普通文件')
        await rename(this.file, backup)
      } catch {
        this.writesBlocked = true
        return this.report('无法备份本地数据，应用使用默认配置启动，当前会话暂停保存。')
      }
      this.report(`无法加载本地数据，原文件已备份为 ${basename(backup)}，应用使用默认配置启动。`)
    }
  }

  private async load(): Promise<void> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    const rawJson = JSON.parse(raw) as unknown
    if (!stateSchema.safeParse(rawJson).success) throw new Error('本地数据格式无效')
    const loaded = rawJson as State
    const label = (item: unknown, i: number) => {
      const name = (item as { name?: unknown } | null)?.name
      return typeof name === 'string' && name.trim() ? `「${name}」` : `第 ${i + 1} 条`
    }
    let normalized = false
    let dropped = 0
    const keepValid = <T>(
      items: unknown[],
      parseItem: (item: unknown) => T,
      formatErr: (item: unknown, i: number, msg: string) => string
    ): T[] =>
      items.flatMap((item, i) => {
        try {
          return [parseItem(item)]
        } catch (error) {
          dropped++
          this.report(formatErr(item, i, errorMessage(error)))
          return []
        }
      })

    const workflows = keepValid(
      loaded.workflows,
      (flow) => {
        const parsed = workflowSchema.parse(flow)
        if (parsed.enabled && (!parsed.nodes.some(isTrigger) || validateWorkflow(parsed))) {
          parsed.enabled = false
          normalized = true
        }
        return parsed
      },
      (flow, i, msg) => `本地流程${label(flow, i)}解析失败，已跳过：${msg}`
    )
    const queue = keepValid(
      Array.isArray(loaded.queue) ? loaded.queue : [],
      (item) => {
        const task = item as QueuedTask
        if (typeof task.entryNodeId !== 'string' || !task.entryNodeId) throw new Error('缺少入口节点标识')
        const parsed = {
          ...task,
          flow: workflowSchema.parse(task.flow),
          dependencies: task.dependencies?.map((d) => workflowSchema.parse(d))
        }
        if (parsed.runId) {
          delete parsed.runId
          normalized = true
        }
        return parsed
      },
      (item, i, msg) =>
        `本地排队任务（流程${label((item as { flow?: unknown } | null)?.flow, i)}）解析失败，已丢弃：${msg}`
    )
    for (const run of loaded.runs) {
      if (run.status !== 'running') continue
      run.status = 'interrupted'
      run.finishedAt = new Date().toISOString()
      normalized = true
    }
    this.state = {
      ...this.state,
      ...loaded,
      theme: loaded.theme === 'dark' ? 'dark' : 'light',
      autoCheckUpdate: typeof loaded.autoCheckUpdate === 'boolean' ? loaded.autoCheckUpdate : true,
      workflows,
      queue
    }
    if (normalized || dropped) {
      try {
        await this.change(() => {})
      } catch {
        this.report('无法写回启动时修复的本地数据，应用继续使用已加载的数据。')
      }
    }
  }

  change<T>(mutate: (draft: State) => T): Promise<T> {
    const next = this.pending.then(async () => {
      if (this.writesBlocked) throw new Error('无法备份原有本地数据，当前会话暂停保存。')
      const draft = structuredClone(this.state)
      const result = mutate(draft)
      await writeFileAtomic(this.file, JSON.stringify(draft), { encoding: 'utf8' })
      this.state = draft
      this.changed()
      return result
    })
    this.pending = next.catch(() => {})
    return next
  }

  flush(): Promise<unknown> {
    return this.pending
  }
}
