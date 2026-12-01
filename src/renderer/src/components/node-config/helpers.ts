export type VariableField = { id: string; label: string }

// 数值输入防呆:空值/NaN/小于下限时回退原值,合法值取整并钳制到范围内(schema 同一约束)。
export function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const input = Number(value)
  if (!Number.isFinite(input) || input < min) return fallback
  return Math.min(Math.max(Math.round(input), min), max)
}

export function toggleListItem<T>(list: readonly T[], item: T, checked: boolean): T[] {
  const next = list.filter((value) => value !== item)
  if (checked) next.push(item)
  return next
}
