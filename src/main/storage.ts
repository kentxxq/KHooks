import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import writeFileAtomic from 'write-file-atomic'
import type { Run, RunSource, Theme } from '../shared/ipc'
import { isTrigger, validateWorkflow, workflowSchema, type Workflow } from '../shared/workflow'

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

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
        this.report('无法备份本地数据，应用使用默认配置启动，当前会话暂停保存。')
        return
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
    const loaded: State | null = JSON.parse(raw)
    if (
      loaded?.version !== 2 ||
      !Array.isArray(loaded.workflows) ||
      !Array.isArray(loaded.runs) ||
      loaded.runs.some(
        (run) => !run || typeof run.status !== 'string' || !Array.isArray(run.steps) || !Array.isArray(run.edges)
      ) ||
      !isRecord(loaded.pollBaselines) ||
      !isRecord(loaded.clockDates) ||
      Object.values(loaded.clockDates).some((dates) => !Array.isArray(dates)) ||
      !isRecord(loaded.ai) ||
      typeof loaded.ai.url !== 'string' ||
      typeof loaded.ai.model !== 'string' ||
      typeof loaded.ai.encryptedKey !== 'string'
    ) {
      throw new Error('本地数据格式无效')
    }
    // 单个流程/队列项损坏时降级剔除并上报,而不是拒绝启动。
    const label = (item: unknown, index: number): string => {
      const name = (item as { name?: unknown } | null)?.name
      return typeof name === 'string' && name.trim() ? `「${name}」` : `第 ${index + 1} 条`
    }
    let normalized = false
    let dropped = 0
    const workflows = loaded.workflows.flatMap((flow, index) => {
      try {
        const parsed = workflowSchema.parse(flow)
        if (parsed.enabled && (!parsed.nodes.some(isTrigger) || validateWorkflow(parsed))) {
          parsed.enabled = false
          normalized = true
        }
        return [parsed]
      } catch (error) {
        dropped++
        this.report(`本地流程${label(flow, index)}解析失败，已跳过：${(error as Error).message}`)
        return []
      }
    })
    const queue = (Array.isArray(loaded.queue) ? loaded.queue : []).flatMap((task, index) => {
      try {
        if (typeof task.entryNodeId !== 'string' || !task.entryNodeId) throw new Error('缺少入口节点标识')
        return [
          {
            ...task,
            flow: workflowSchema.parse(task.flow),
            dependencies: task.dependencies?.map((item) => workflowSchema.parse(item))
          }
        ]
      } catch (error) {
        dropped++
        this.report(`本地排队任务（流程${label(task?.flow, index)}）解析失败，已丢弃：${(error as Error).message}`)
        return []
      }
    })
    for (const task of queue) {
      if (!task.runId) continue
      delete task.runId
      normalized = true
    }
    for (const run of loaded.runs) {
      if (run.status !== 'running') continue
      run.status = 'interrupted'
      run.finishedAt = new Date().toISOString()
      normalized = true
    }
    this.state = {
      version: 2,
      theme: loaded.theme === 'dark' ? 'dark' : 'light',
      autoCheckUpdate: typeof loaded.autoCheckUpdate === 'boolean' ? loaded.autoCheckUpdate : true,
      workflows,
      pollBaselines: loaded.pollBaselines,
      clockDates: loaded.clockDates,
      queue,
      runs: loaded.runs,
      ai: loaded.ai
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
