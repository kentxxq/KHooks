import { errorMessage } from './utils'

export type BatchResult = { index: number; item: unknown } & (
  | { value: unknown; error?: never }
  | { error: string; value?: never }
)
export async function collectBatch(
  items: unknown[],
  signal: AbortSignal,
  run: (item: unknown, index: number) => unknown
): Promise<BatchResult[]> {
  const results: BatchResult[] = []
  let next = 0
  const worker = async () => {
    while (!signal.aborted && next < items.length) {
      const index = next++
      const item = items[index]
      try {
        results[index] = { index, item, value: await run(item, index) }
      } catch (error) {
        if (signal.aborted) return
        results[index] = { index, item, error: errorMessage(error) }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(10, items.length) }, worker))
  signal.throwIfAborted()
  return results
}
