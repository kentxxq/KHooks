import { defineStore } from 'pinia'
import { ref } from 'vue'
import { useToast } from '@nuxt/ui/composables/useToast'
import type { Desktop, Run, RunSource, Snapshot } from '../../shared/ipc'
import { builtinWorkflow, builtinWorkflows } from '../../shared/builtin-workflows'
import { executionEntries, nodeLabel, type FlowNode, type Graph, type Workflow } from '../../shared/workflow'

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

export function allWorkflows(workflows?: readonly Workflow[]): Workflow[] {
  return [...builtinWorkflows, ...(workflows ?? [])]
}

export function findWorkflow(id: string, workflows?: readonly Workflow[]): Workflow | undefined {
  return builtinWorkflow(id) ?? workflows?.find((flow) => flow.id === id)
}

export function defaultCopyName(name: string): string {
  const suffix = ' 副本'
  return name.slice(0, 100 - suffix.length).trimEnd() + suffix
}

export function formatDuration(startedAt?: string | null, finishedAt?: string | null, empty = '—'): string {
  if (!startedAt || !finishedAt) return empty
  const ms = Math.max(0, new Date(finishedAt).getTime() - new Date(startedAt).getTime())
  if (ms < 1000) return `${ms}ms`
  const sec = ms / 1000
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 2 : 1)}s`
  return `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`
}

export { nodeIcons } from './node-icons'
export const nodeDragType = 'application/x-khooks-node'
export type SubWorkflowEntry = { id: string; name: string; args: Record<string, string> }
export type LibraryNode = FlowNode['type'] | SubWorkflowEntry

export function nodeDragKey(source: LibraryNode): string {
  return typeof source === 'string' ? source : `call:${source.id}`
}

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

export function errorMessage(cause: unknown): string {
  return cause instanceof Error
    ? cause.message.replace(/^Error invoking remote method '[^']+': Error: /, '')
    : String(cause)
}

export function dateTime(value?: string | null): string {
  return value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—'
}

export function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value))
}
