import { executionEntry, graphTopology, isEntry, type FlowEdge, type Graph } from '../../shared/workflow'

export type NodeGeometry = {
  width: number
  height: number
  inputY?: number
  outputY?: Partial<Record<FlowEdge['port'], number>>
}

type Subtree = { height: number; nodeY: number; childTop: number[] }

const fallbackGeometry: NodeGeometry = { width: 220, height: 148 }
const portOrder: Record<FlowEdge['port'], number> = { next: 0, yes: 0, no: 1, error: 1 }
const columnGap = 72
const branchGap = 48
const rootGap = 72

// 未汇合的流程按树排列，以对齐各分支的出口。
export function arrangeWorkflow(graph: Graph, measurements: ReadonlyMap<string, NodeGeometry>) {
  const geometry = (id: string) => measurements.get(id) ?? fallbackGeometry
  const incoming = new Set<string>()
  const children = new Map(graph.nodes.map(({ id }) => [id, [] as FlowEdge[]]))
  for (const edge of graph.edges) {
    if (incoming.has(edge.to)) return arrangeMergedWorkflow(graph, geometry)
    children.get(edge.from)?.push(edge)
    incoming.add(edge.to)
  }
  for (const edges of children.values()) edges.sort((a, b) => portOrder[a.port] - portOrder[b.port])

  const start = executionEntry(graph)
  const roots = graph.nodes.filter(({ id }) => !incoming.has(id)).map(({ id }) => id)
  const connected = (id: string) => Boolean(children.get(id)?.length)
  roots.sort((a, b) => Number(connected(b)) - Number(connected(a)))
  const entry = start && (isEntry(start) || connected(start.id)) ? start.id : roots[0]
  const entryIndex = entry ? roots.indexOf(entry) : -1
  if (entryIndex > 0) roots.unshift(...roots.splice(entryIndex, 1))

  const visits = roots.map((id) => ({ id, depth: 0 }))
  const columnWidths: number[] = []
  for (const { id, depth } of visits) {
    columnWidths[depth] = Math.max(columnWidths[depth] ?? 0, geometry(id).width)
    for (const { to } of children.get(id) ?? []) visits.push({ id: to, depth: depth + 1 })
  }
  let columnStart = 0
  const columnX = columnWidths.map((width) => {
    const x = columnStart
    columnStart += width + columnGap
    return x
  })

  const subtrees = new Map<string, Subtree>()
  for (const { id } of visits.toReversed()) {
    const size = geometry(id)
    const edges = children.get(id) ?? []
    const first = edges[0]
    const childTop: number[] = []
    let bottom = 0
    for (const [index, edge] of edges.entries()) {
      const top = index === 0 ? bottom : bottom + branchGap
      childTop.push(top)
      bottom = top + subtrees.get(edge.to)!.height
    }
    let nodeY = 0
    if (first) {
      const nextSize = geometry(first.to)
      const inputY = nextSize.inputY ?? nextSize.height / 2
      const outputY = size.outputY?.[first.port] ?? size.height / 2
      nodeY = subtrees.get(first.to)!.nodeY + inputY - outputY
    }
    const offset = Math.max(0, -nodeY)
    subtrees.set(id, {
      height: Math.max(bottom, nodeY + size.height) + offset,
      nodeY: nodeY + offset,
      childTop: childTop.map((top) => top + offset)
    })
  }

  let rootTop = 0
  const placements = roots.map((id) => {
    const top = rootTop
    rootTop += subtrees.get(id)!.height + rootGap
    return { id, depth: 0, top }
  })
  const positions: { id: string; x: number; y: number }[] = []
  for (const { id, depth, top } of placements) {
    const { nodeY, childTop } = subtrees.get(id)!
    positions.push({ id, x: columnX[depth], y: top + nodeY })
    for (const [index, { to }] of (children.get(id) ?? []).entries()) {
      placements.push({ id: to, depth: depth + 1, top: top + childTop[index] })
    }
  }
  return positions
}

function arrangeMergedWorkflow(graph: Graph, geometry: (id: string) => NodeGeometry) {
  const { ordered, incoming } = graphTopology(graph)
  const depth = new Map<string, number>()
  const columns: string[][] = []
  for (const id of ordered) {
    let column = 0
    for (const parent of incoming.get(id)!) column = Math.max(column, depth.get(parent)! + 1)
    depth.set(id, column)
    const nodes = (columns[column] ??= [])
    nodes.push(id)
  }
  let x = 0
  return columns.flatMap((ids) => {
    let width = 0
    let y = 0
    const positions = ids.map((id) => {
      const position = { id, x, y }
      const size = geometry(id)
      width = Math.max(width, size.width)
      y += size.height + branchGap
      return position
    })
    x += width + columnGap
    return positions
  })
}
