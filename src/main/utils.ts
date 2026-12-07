import { JSONPath } from 'jsonpath-plus'
import type { z } from 'zod'
import { inputOf, zodMessage, type Workflow } from '../shared/workflow'

export const sensitiveField = /authorization|cookie|password|token|secret|api[-_]?key/i
export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))
export const isMissing = (error: unknown): boolean =>
  ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')
export function parseSchema<T>(
  schema: z.ZodType<T>,
  input: unknown,
  prefix: string,
  ErrorCtor: new (msg: string) => Error = Error
): T {
  const result = schema.safeParse(input)
  if (!result.success) throw new ErrorCtor(prefix + zodMessage(result.error))
  return result.data
}
export const toHeaders = (headers: { name: string; value: string }[], mapValue = (v: string) => v): Headers =>
  new Headers(headers.map(({ name, value }): [string, string] => [name, mapValue(value)]))
export function queryJsonPath(json: unknown, path: string): unknown {
  const result = JSONPath<unknown[]>({
    path,
    json: json as string | number | boolean | object | null,
    eval: false,
    wrap: true
  })
  if (result.length !== 1 || result[0] === undefined) throw new Error('JSONPath 必须匹配一个值')
  return result[0]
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
