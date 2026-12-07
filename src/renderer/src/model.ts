import { defineStore } from 'pinia'
import { ref, type Ref } from 'vue'
import { useToast } from '@nuxt/ui/composables/useToast'
import type { Desktop, Run, RunSource, Snapshot } from '../../shared/ipc'
import { builtinWorkflow, builtinWorkflows } from '../../shared/builtin-workflows'
import { executionEntries, inputOf, nodeLabel, type FlowNode, type Graph, type Workflow } from '../../shared/workflow'

declare global {
  interface Window {
    khooks: Desktop
  }
}

export const desktop = window.khooks

export const useDesktop = defineStore('desktop', () => {
  const data = ref<Snapshot>()
  const toast = useToast()
  let request = 0
  async function refresh(): Promise<void> {
    const version = ++request
    try {
      const next = await desktop.snapshot()
      if (version === request) data.value = next
    } catch (cause) {
      if (version === request) toast.add({ id: 'snapshot-error', title: errorMessage(cause), color: 'error' })
    }
  }
  return { data, refresh }
})

export const runLabels: Record<Run['status'], string> = {
  running: '执行中',
  success: '成功',
  failed: '失败',
  interrupted: '应用退出中断',
  cancelled: '被新事件中断'
}
export const sourceLabels: Record<RunSource, string> = {
  automatic: '自动触发',
  manual: '手动运行',
  preview: '草稿试跑'
}
export const btnGhost = { color: 'neutral', variant: 'ghost', size: 'xs' } as const
export const btnOutline = { color: 'neutral', variant: 'outline', size: 'xs' } as const
export const btnSmGhost = { color: 'neutral', variant: 'ghost', size: 'sm' } as const
export const btnSmOut = { color: 'neutral', variant: 'outline', size: 'sm' } as const
export const btnOut = { color: 'neutral', variant: 'outline' } as const
export const btnSoft = { color: 'primary', variant: 'soft', size: 'sm' } as const

export const allWorkflows = (workflows?: readonly Workflow[]): Workflow[] => [...builtinWorkflows, ...(workflows ?? [])]
export const findWorkflow = (id: string, workflows?: readonly Workflow[]) =>
  builtinWorkflow(id) ?? workflows?.find((f) => f.id === id)
export const defaultCopyName = (name: string) => `${name.slice(0, 97).trimEnd()} 副本`

export function formatDuration(startedAt?: string | null, finishedAt?: string | null, empty = '—'): string {
  if (!startedAt || !finishedAt) return empty
  const ms = Math.max(0, new Date(finishedAt).getTime() - new Date(startedAt).getTime())
  if (ms < 1000) return `${ms}ms`
  const sec = ms / 1000
  return sec < 60 ? `${sec.toFixed(sec < 10 ? 2 : 1)}s` : `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`
}

export { nodeIcons } from './node-icons'
export const nodeDragType = 'application/x-khooks-node'
export type SubWorkflowEntry = { id: string; name: string; args: Record<string, string> }
export type LibraryNode = FlowNode['type'] | SubWorkflowEntry
export const nodeDragKey = (source: LibraryNode) => (typeof source === 'string' ? source : `call:${source.id}`)

export function entryOptions(graph: Graph) {
  const options = executionEntries(graph).map((node) => ({ label: nodeLabel(graph, node), value: node.id }))
  const counts = new Map<string, number>()
  for (const { label } of options) counts.set(label, (counts.get(label) ?? 0) + 1)
  const indexes = new Map<string, number>()
  return options.map(({ label, value }) => {
    if (counts.get(label) === 1) return { label, value }
    const index = (indexes.get(label) ?? 0) + 1
    indexes.set(label, index)
    return { label: `${label} ${index}`, value }
  })
}

export const errorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : String(cause)
export const dateTime = (value?: string | null) =>
  value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—'
export const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value))
export const defaultInputsJson = (graph?: Graph) =>
  JSON.stringify(
    Object.fromEntries((graph ? (inputOf(graph)?.fields ?? []) : []).map(({ key }) => [key, null])),
    null,
    2
  )

export function parseJsonObject(raw: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error('运行参数需要有效的 JSON 对象')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('运行参数需要 JSON 对象')
  return value as Record<string, unknown>
}

export async function runTask<T>(
  busyRef: Ref<T | undefined> | Ref<boolean>,
  value: T,
  fn: () => Promise<void>,
  toast: ReturnType<typeof useToast>
) {
  if (busyRef.value) return
  ;(busyRef as Ref<unknown>).value = value
  try {
    await fn()
  } catch (cause) {
    toast.add({ title: errorMessage(cause), color: 'error' })
  } finally {
    ;(busyRef as Ref<unknown>).value = typeof busyRef.value === 'boolean' ? false : undefined
  }
}
