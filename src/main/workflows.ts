import { randomUUID } from 'node:crypto'
import type { Engine } from './engine'
import type { Storage } from './storage'
import { errorMessage, parseSchema } from './utils'
import { graphSchema, validateWorkflow, type Graph, type Workflow } from '../shared/workflow'
import { builtinWorkflow } from '../shared/builtin-workflows'

export class InvalidWorkflow extends Error {}
export function parseRunnableGraph(input: unknown): Graph {
  const data = parseSchema(graphSchema, input, '流程格式无效：', InvalidWorkflow)
  const error = validateWorkflow(data)
  if (error) throw new InvalidWorkflow(`流程未通过校验：${error}`)
  return data
}
export class WorkflowEnableError extends Error {
  constructor(
    readonly workflowId: string,
    cause: unknown
  ) {
    super(`流程已保存，但启用失败：${errorMessage(cause)}`, { cause })
  }
}

export class Workflows {
  constructor(
    private readonly store: Storage,
    private readonly engine: Engine
  ) {}
  get(id: string): Workflow | undefined {
    return builtinWorkflow(id) ?? this.store.state.workflows.find((flow) => flow.id === id)
  }
  save(flow: Workflow): Promise<void> {
    return this.engine.save(flow)
  }
  async createFromGraph(input: unknown, enable = false): Promise<Workflow> {
    const flow: Workflow = { ...parseRunnableGraph(input), id: randomUUID(), enabled: false }
    await this.engine.save(flow)
    if (enable) {
      try {
        await this.engine.enable(flow.id, true)
      } catch (cause) {
        throw new WorkflowEnableError(flow.id, cause)
      }
    }
    return { ...flow, enabled: enable }
  }
}
