import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import writeFileAtomic from 'write-file-atomic'
import type { IpSample, Run, RunSource, Theme } from '../shared/ipc'
import {
  changeKey,
  componentSchema,
  createSiteConfig,
  formatFieldRef,
  isTrigger,
  mapNodeTemplates,
  upgradeBatchHttp,
  upgradeBatchNodes,
  validateWorkflow,
  workflowSchema,
  type NodeComponent,
  type SiteConfig,
  type Workflow
} from '../shared/workflow'

export type QueuedTask = {
  id: string
  flow: Workflow
  dependencies?: Workflow[]
  payload: unknown
  allowDisabled: boolean
  runId?: string
  source?: RunSource
  entryNodeId?: string
}

export type State = {
  version: 2
  theme: Theme
  autoCheckUpdate: boolean
  workflows: Workflow[]
  components: NodeComponent[]
  baselines: Record<string, string>
  samples: Record<string, IpSample>
  pollBaselines: Record<string, unknown>
  clockDates: Record<string, string[]>
  queue: QueuedTask[]
  runs: Run[]
  ai: { url: string; model: string; encryptedKey: string }
}

function isRetiredSite(site: { id: string }): boolean {
  return site.id === 'sohu' || site.id === 'cip'
}

function migrateSites(sites: SiteConfig[]): SiteConfig[] {
  return sites.flatMap((site) => {
    const id: string = site.id
    if (id === 'cip') return []
    return [id === 'sohu' ? createSiteConfig('kentxxq') : site]
  })
}

function migrateTemplate(value: string): string {
  return value.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_expression, path: string) => formatFieldRef(path))
}

export class Storage {
  state: State = {
    version: 2,
    theme: 'light',
    autoCheckUpdate: true,
    workflows: [],
    components: [],
    baselines: {},
    samples: {},
    runs: [],
    pollBaselines: {},
    clockDates: {},
    queue: [],
    ai: { url: '', model: '', encryptedKey: '' }
  }
  private pending: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly file: string,
    private readonly changed: () => void = () => {},
    private readonly report: (message: string) => void = () => {}
  ) {}

  async open(): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true })
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    const loaded: Omit<State, 'version'> & { version: 1 | 2 } = JSON.parse(raw)
    if (
      (loaded.version !== 1 && loaded.version !== 2) ||
      !Array.isArray(loaded.workflows) ||
      !Array.isArray(loaded.runs) ||
      !loaded.samples ||
      !loaded.baselines ||
      !loaded.ai
    ) {
      throw new Error('本地数据格式无效')
    }
    const state: State = { ...loaded, version: 2 }
    state.pollBaselines ??= {}
    const upgradeTemplates = loaded.version === 1
    const readWorkflow = (source: unknown): Workflow => {
      const workflow = workflowSchema.parse(source)
      if (upgradeTemplates) for (const node of workflow.nodes) mapNodeTemplates(node, migrateTemplate)
      return workflow
    }
    // 单个流程/组件/队列项损坏时降级剔除并上报,而不是拒绝启动。
    const label = (item: unknown, index: number): string => {
      const name = (item as { name?: unknown } | null)?.name
      return typeof name === 'string' && name.trim() ? `「${name}」` : `第 ${index + 1} 条`
    }
    let migrated = upgradeTemplates
    let dropped = 0
    state.workflows = state.workflows.flatMap((flow, index) => {
      try {
        for (const node of flow.nodes) {
          if (node.type !== 'ip' || !node.sites.some(isRetiredSite)) continue
          node.sites = migrateSites(node.sites)
          if (node.sites.length === 0) flow.enabled = false
          for (const key of [flow.id, changeKey(flow.id, node.id)]) {
            delete state.baselines[key]
            delete state.samples[key]
          }
          migrated = true
        }
        const parsed = readWorkflow(flow)
        if (upgradeBatchNodes(parsed)) migrated = true
        if (parsed.enabled && (!parsed.nodes.some(isTrigger) || validateWorkflow(parsed))) {
          parsed.enabled = false
          migrated = true
        }
        return [parsed]
      } catch (error) {
        dropped++
        this.report(`本地流程${label(flow, index)}解析失败，已跳过：${(error as Error).message}`)
        return []
      }
    })
    state.components = (Array.isArray(state.components) ? state.components : []).flatMap((component, index) => {
      try {
        if (component.config.type === 'ip' && component.config.sites.some(isRetiredSite)) {
          component.config.sites = migrateSites(component.config.sites)
          migrated = true
        }
        const parsed = componentSchema.parse(component)
        if (upgradeTemplates) mapNodeTemplates(parsed.config, migrateTemplate)
        const upgraded = upgradeBatchHttp(parsed.config)
        if (upgraded) {
          parsed.config = upgraded
          migrated = true
        }
        return [parsed]
      } catch (error) {
        dropped++
        this.report(`本地组件${label(component, index)}解析失败，已跳过：${(error as Error).message}`)
        return []
      }
    })
    state.clockDates ??= {}
    for (const flow of state.workflows) {
      if (!Object.hasOwn(state.clockDates, flow.id)) continue
      const timer = flow.nodes.find((node) => node.type === 'interval')
      if (timer) {
        const key = changeKey(flow.id, timer.id)
        state.clockDates[key] ??= state.clockDates[flow.id]
      }
      delete state.clockDates[flow.id]
      migrated = true
    }
    state.queue = (Array.isArray(state.queue) ? state.queue : []).flatMap((task, index) => {
      try {
        return [{ ...task, flow: readWorkflow(task.flow), dependencies: task.dependencies?.map(readWorkflow) }]
      } catch (error) {
        dropped++
        this.report(`本地排队任务（流程${label(task?.flow, index)}）解析失败，已丢弃：${(error as Error).message}`)
        return []
      }
    })
    if (upgradeTemplates) {
      for (const run of state.runs) {
        const snapshot = workflowSchema.safeParse(run?.workflow)
        if (!snapshot.success) continue
        for (const node of snapshot.data.nodes) mapNodeTemplates(node, migrateTemplate)
        run.workflow = snapshot.data
      }
    }
    state.theme = state.theme === 'dark' ? 'dark' : 'light'
    state.autoCheckUpdate = typeof loaded.autoCheckUpdate === 'boolean' ? loaded.autoCheckUpdate : true
    this.state = state
    if (
      migrated ||
      dropped ||
      state.queue.some((task) => task.runId) ||
      state.runs.some((run) => run.status === 'running')
    ) {
      await this.change((draft) => {
        for (const task of draft.queue) delete task.runId
        for (const run of draft.runs.filter((run) => run.status === 'running')) {
          run.status = 'interrupted'
          run.finishedAt = new Date().toISOString()
        }
      })
    }
  }

  change<T>(mutate: (draft: State) => T): Promise<T> {
    const next = this.pending.then(async () => {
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
