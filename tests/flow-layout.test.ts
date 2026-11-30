import { expect, it } from 'vite-plus/test'
import { arrangeWorkflow } from '../src/renderer/src/flow-layout'
import type { Graph } from '../src/shared/workflow'

it('整理布局按执行顺序分列，条件分支和独立节点分别摆放', () => {
  const graph: Graph = {
    name: '布局测试',
    nodes: [
      { id: 'loose', type: 'data', x: 500, y: 300, value: 'null' },
      { id: 'start', type: 'manual', x: 400, y: 300 },
      { id: 'check', type: 'condition', x: 300, y: 300, field: 'start.triggeredAt', operator: 'exists', value: '' },
      { id: 'yes', type: 'data', x: 200, y: 300, value: 'true' },
      { id: 'no', type: 'data', x: 200, y: 300, value: 'false' }
    ],
    edges: [
      { id: 'next', from: 'start', to: 'check', port: 'next' },
      { id: 'no', from: 'check', to: 'no', port: 'no' },
      { id: 'yes', from: 'check', to: 'yes', port: 'yes' }
    ]
  }
  const original = structuredClone(graph)
  const measurements = new Map([['yes', { width: 240, height: 180 }]])
  const positions = Object.fromEntries(arrangeWorkflow(graph, measurements).map((point) => [point.id, point]))

  expect(positions.start.x).toBeLessThan(positions.check.x)
  expect(positions.check.x).toBeLessThan(positions.yes.x)
  expect(positions.yes.x).toBe(positions.no.x)
  expect(positions.yes.y + 180).toBeLessThan(positions.no.y)
  expect(positions.loose.x).toBe(positions.start.x)
  expect(positions.loose.y).toBeGreaterThan(positions.no.y)
  expect(graph).toEqual(original)
})
