import { builtinWorkflow } from '../shared/builtin-workflows'
import {
  executionEntries,
  executionEntry,
  inputOf,
  isTrigger,
  outputOf,
  validateWorkflow,
  workflowReference,
  type Workflow
} from '../shared/workflow'

export function subWorkflowReferences(flow: Workflow) {
  return flow.nodes.flatMap((node) => workflowReference(node) ?? [])
}

export function workflowContract(flow: Workflow): string {
  const input = inputOf(flow)
  const output = outputOf(flow)
  const names = (input?.fields ?? []).map(({ key, type }) => `${key}:${type}`).sort()
  return JSON.stringify([names, Object.keys(output?.fields ?? {}).sort()])
}

export function preserveCallerEntries(flow: Workflow, previous: Workflow | undefined, workflows: Workflow[]): void {
  if (!previous) return
  const oldEntry = executionEntry(previous)
  const requiresSelection = executionEntries(flow).length > 1
  for (const caller of workflows) {
    for (const node of caller.nodes) {
      const reference = workflowReference(node)
      if (reference?.workflowId !== flow.id) continue
      if (reference.entryNodeId !== undefined) {
        if (!executionEntry(flow, reference.entryNodeId)) throw new Error('该入口仍被子工作流调用，请先更新调用方')
        continue
      }
      if (!requiresSelection) continue
      if (!oldEntry || !isTrigger(oldEntry) || !executionEntry(flow, oldEntry.id))
        throw new Error('原入口仍被子工作流调用，请保留该入口')
      if (node.type === 'call') node.entryNodeId = oldEntry.id
      if (node.type === 'parallel') {
        node.workflowId = undefined
        node.target = { kind: 'workflow', workflowId: flow.id, entryNodeId: oldEntry.id, args: reference.args ?? {} }
      }
    }
  }
}

export function workflowDependencies(flow: Workflow, workflows: Workflow[], draft = false): Workflow[] {
  const available = new Map(workflows.map((candidate) => [candidate.id, candidate]))
  available.set(flow.id, flow)
  const visited = new Map<string, Workflow>()
  const path = new Set([flow.id])
  function visit(parent: Workflow): void {
    for (const node of subWorkflowReferences(parent)) {
      if (draft && parent === flow && !node.workflowId) continue
      if (path.has(node.workflowId)) throw new Error('子工作流调用不能形成环路')
      const child = builtinWorkflow(node.workflowId) ?? available.get(node.workflowId)
      if (!child) throw new Error('找不到被调用的工作流')
      if (!executionEntry(child, node.entryNodeId)) throw new Error(`请选择「${child.name}」的有效入口`)
      const expected = (inputOf(child)?.fields ?? []).map((field) => field.key)
      if (node.args === undefined && expected.length && (expected.length !== 1 || expected[0] !== 'item'))
        throw new Error('并行遍历的子工作流可以无参数，或声明一个名为 item 的输入字段')
      const args = node.args
      if (
        args &&
        !(
          (draft && parent === flow) ||
          (expected.length === Object.keys(args).length && expected.every((key) => Object.hasOwn(args, key)))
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

export function validateInputs(flow: Workflow, values: Record<string, unknown>): void {
  for (const { key, type } of inputOf(flow)?.fields ?? []) {
    if (!Object.hasOwn(values, key) || values[key] === undefined) throw new Error(`缺少输入字段 ${key}`)
    const value = values[key]
    if (type === 'json') continue
    const actual = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value
    if (actual !== type) throw new Error(`输入字段 ${key} 需要 ${type} 类型`)
  }
}
