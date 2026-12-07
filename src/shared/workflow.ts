import { z } from 'zod'

export const idSchema = z.string().regex(/^[\w-]{1,80}$/)
const s = (n: number) => z.string().max(n)
const base = {
  id: idSchema,
  x: z.number(),
  y: z.number(),
  name: z
    .string()
    .trim()
    .max(100)
    .transform((v) => v || undefined)
    .optional()
}
export const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'] as const
export const busyPolicies = { skip: '忙碌跳过', queue: '持久排队', latest: '中断并运行最新事件' } as const
export const fileEvents = { added: '新增', changed: '修改', removed: '删除' } as const
const fileChangeFields = {
  event: '文件事件',
  path: '路径',
  relativePath: '相对路径',
  name: '名称',
  isDirectory: '是否目录',
  size: '文件大小',
  modifiedAt: '修改时间'
} as const
export type FileChange = {
  event: keyof typeof fileEvents
  path: string
  relativePath: string
  name: string
  isDirectory: boolean
  size: number | null
  modifiedAt: string
}
export type FileWatchOutput = { watchPath: string; detectedAt: string; changes: FileChange[] }
export const systemEvents = {
  playing: '开始播放',
  stopped: '停止播放',
  offline: '网络断开',
  online: '网络恢复',
  screenOff: '屏幕关闭',
  screenOn: '屏幕点亮'
} as const
const rule = z.strictObject({
  field: s(300),
  operator: z.enum(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'exists', 'contains', 'startsWith', 'endsWith']),
  value: s(2000)
})
export type Rule = z.infer<typeof rule>
export const conversions = { keep: '保留类型', text: '文本', number: '数字', boolean: '布尔' } as const
const keys = <T extends object>(o: T) => Object.keys(o) as (keyof T & string)[]
export const systemEventSchema = z.enum(keys(systemEvents))
export const parameterTypes = ['string', 'number', 'boolean', 'object', 'array', 'json'] as const
const fmt = z.enum(['text', 'json'])
const hdrs = z.array(z.strictObject({ name: s(100), value: s(4000) })).max(30)
const secs = z.number().int().min(1).max(86400)
const retry = z.strictObject({ count: z.number().int().min(1).max(3), seconds: secs }).optional()
const exprMap = z.record(idSchema, s(32000)).refine((v) => Object.keys(v).length <= 50)
const nd = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.strictObject({ ...base, type: z.literal(type), ...shape })
const act = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) => nd(type, { ...shape, retry })

const nodeSchema = z.discriminatedUnion('type', [
  nd('manual', {}),
  nd('interval', {
    seconds: secs,
    clock: z
      .strictObject({
        time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
        days: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional()
      })
      .optional()
  }),
  nd('fileWatch', {
    path: s(4096),
    target: z.enum(['file', 'directory']),
    recursive: z.boolean().optional(),
    events: z.array(z.enum(keys(fileEvents))).max(3)
  }),
  act('httpPoll', { url: s(4000), headers: hdrs, jsonPath: s(200) }),
  nd('system', { events: z.array(systemEventSchema).max(6) }),
  act('condition', {
    ...rule.shape,
    group: z.strictObject({ match: z.enum(['all', 'any']), rules: z.array(rule).max(20) }).optional()
  }),
  act('delay', { seconds: secs }),
  act('data', {
    value: s(32000),
    mapping: z
      .array(z.strictObject({ key: s(200), value: s(32000), convert: z.enum(keys(conversions)) }))
      .max(50)
      .optional()
  }),
  act('notification', { title: s(100), body: s(1000) }),
  act('http', {
    method: z.enum(methods),
    url: s(4000),
    headers: hdrs,
    body: s(32000),
    timeoutMs: z.number().int().min(1).max(60000).optional(),
    noStore: z.boolean().optional()
  }),
  act('fileRead', { path: s(4096), format: fmt }),
  act('fileWrite', { path: s(4096), format: fmt, content: z.string() }),
  act('fileCopy', { source: s(4096), destination: s(4096), overwrite: z.boolean(), mirror: z.boolean() }),
  act('llm', { system: s(32000), prompt: s(32000), format: fmt }),
  nd('input', { fields: z.array(z.strictObject({ key: idSchema, type: z.enum(parameterTypes) })).max(50) }),
  nd('output', { fields: exprMap }),
  act('call', { workflowId: idSchema.or(z.literal('')), entryNodeId: idSchema.optional(), args: exprMap }),
  act('parallel', { items: s(32000) }),
  act('extract', { value: s(32000), mode: s(32000), selector: s(32000), check: z.enum(['none', 'ipv4']) }),
  act('vote', { items: s(32000), field: s(200), value: s(32000).optional() }),
  act('collect', { value: s(32000) }),
  act('valueChange', { value: s(32000) })
])

export const graphSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  nodes: z.array(nodeSchema),
  edges: z.array(
    z.strictObject({ id: idSchema, from: idSchema, to: idSchema, port: z.enum(['next', 'yes', 'no', 'error']) })
  )
})
export const workflowSchema = graphSchema.extend({
  id: idSchema,
  enabled: z.boolean(),
  busyPolicy: z.enum(keys(busyPolicies)).optional()
})
export type Graph = z.infer<typeof graphSchema>
export type Workflow = z.infer<typeof workflowSchema>
export type FlowNode = z.infer<typeof nodeSchema>
export type TriggerNode = Extract<FlowNode, { type: 'manual' | 'interval' | 'fileWatch' | 'system' }>
export type ChangeNode = Extract<FlowNode, { type: 'httpPoll' | 'valueChange' }>
export type CallNode = Extract<FlowNode, { type: 'call' }>
export type FlowEdge = Graph['edges'][number]

type NodeType = FlowNode['type']
const trigOut = { triggeredAt: '触发时间' }
const specs: Record<NodeType, [string, Record<string, unknown>, Record<string, string>?]> = {
  manual: ['手动触发', {}, trigOut],
  interval: ['定时触发', { seconds: 60 }, trigOut],
  fileWatch: [
    '本地文件变化',
    { path: '', target: 'directory', recursive: false, events: ['added', 'changed', 'removed'] },
    { watchPath: '监听路径', detectedAt: '检测时间', changes: '变化列表' }
  ],
  httpPoll: [
    'HTTP 数据变化',
    { url: '', headers: [], jsonPath: '' },
    { changed: '是否变化', previous: '旧值', value: '新值', status: 'HTTP 状态码', triggeredAt: '检测时间' }
  ],
  system: [
    'Windows 本机事件',
    { events: [] },
    { event: '系统事件', state: '状态', appId: '应用标识', triggeredAt: '触发时间' }
  ],
  condition: ['条件分支', { field: '', operator: 'eq', value: '' }, { matched: '条件是否满足' }],
  http: [
    'HTTP 请求',
    { method: 'GET', url: '', headers: [], body: '' },
    { status: 'HTTP 状态码', body: '响应内容', headers: '响应头' }
  ],
  delay: ['延时等待', { seconds: 5 }, { seconds: '等待秒数' }],
  data: ['设置数据', { value: '{}', mapping: [{ key: '', value: '', convert: 'keep' }] }],
  notification: ['Windows 通知', { title: '', body: '' }, { sent: '通知是否已发送' }],
  fileRead: ['读取文件', { path: '', format: 'text' }, { path: '文件路径', content: '文件内容' }],
  fileWrite: ['写入文件', { path: '', format: 'text', content: '' }, { path: '文件路径', bytes: '写入字节数' }],
  fileCopy: [
    '复制文件或文件夹',
    { source: '', destination: '', overwrite: false, mirror: false },
    { source: '源路径', destination: '目标路径', isDirectory: '是否目录' }
  ],
  llm: ['大模型', { system: '', prompt: '', format: 'text' }, { value: '模型输出' }],
  input: ['输入', { fields: [] }],
  output: ['输出', { fields: {} }, {}],
  call: ['子工作流', { workflowId: '', args: {} }],
  parallel: ['并行遍历', { items: '[]' }],
  extract: ['提取数据', { value: 'null', mode: 'text', selector: '', check: 'none' }, { value: '提取值' }],
  vote: [
    '计票',
    { items: '[]', field: '' },
    { winner: '最高票值', winnerVotes: '最高票数', votes: '票数统计', results: '各项结果' }
  ],
  collect: ['汇总结果', { value: 'null' }, { values: '成功结果列表', results: '全部结果明细' }],
  valueChange: ['值变化', { value: 'null' }, { value: '新值', previous: '旧值', changed: '是否变化' }]
}

export const nodeNames = Object.fromEntries(Object.entries(specs).map(([t, [n]]) => [t, n])) as Record<NodeType, string>
export function nodeLabel(graph: Graph, item: FlowNode): string {
  const custom = item.name?.trim()
  if (custom) return `${custom} · ${nodeNames[item.type]}`
  const siblings = graph.nodes.filter((e) => e.type === item.type)
  return nodeNames[item.type] + (siblings.length > 1 ? ` ${siblings.findIndex((e) => e.id === item.id) + 1}` : '')
}
export const createNode = (type: NodeType, id: string, x: number, y: number): FlowNode =>
  ({ id, x, y, type, ...structuredClone(specs[type][1]) }) as FlowNode
export const isTrigger = <T extends Pick<FlowNode, 'type'>>(i: T): i is T & Pick<TriggerNode, 'type'> =>
  i.type === 'manual' || i.type === 'interval' || i.type === 'fileWatch' || i.type === 'system'
export const isChangeNode = (i: FlowNode): i is ChangeNode => i.type === 'httpPoll' || i.type === 'valueChange'
export const changeConfig = (i: ChangeNode): string =>
  i.type === 'valueChange' ? i.value : JSON.stringify([i.url, i.headers, i.jsonPath])
export const inputOf = (g: Graph) => g.nodes.find((i) => i.type === 'input')
export const outputOf = (g: Graph) => g.nodes.find((i) => i.type === 'output')
export const isEntry = (i: Pick<FlowNode, 'type'>) => isTrigger(i) || i.type === 'input'
export const changeKey = (flowId: string, nodeId: string) => `${flowId}.${nodeId}`

export function executionEntries(graph: Graph): FlowNode[] {
  const explicit = graph.nodes.filter(isEntry)
  if (explicit.length) return explicit
  const incoming = new Set(graph.edges.map(({ to }) => to))
  const roots = graph.nodes.filter(({ id }) => !incoming.has(id))
  return roots.length === 1 ? roots : []
}
export function executionEntry(graph: Graph, entryNodeId?: string): FlowNode | undefined {
  const entries = executionEntries(graph)
  return entryNodeId === undefined
    ? entries.length === 1
      ? entries[0]
      : undefined
    : entries.find((e) => e.id === entryNodeId)
}

const isAbsoluteFilePath = (v: string) => /^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+|\/)/i.test(v)
export function parseHttpUrl(value: string): URL {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('请输入 HTTP(S) 地址，凭据请填在请求头中')
  return url
}

const fieldSyntax = /^[\w-]+(?:\.[\w-]+)+$/
const templateField = /@\{([\w.-]+)\}/g
const exactTemplateField = new RegExp(`^${templateField.source}$`)
export const formatFieldRef = (ref: string) => `@{${ref}}`
export const exactFieldRef = (t: string): string | undefined => {
  const m = exactTemplateField.exec(t)
  return m?.[0] === t ? m[1] : undefined
}
const fieldRefs = (t: string) => Array.from(t.matchAll(templateField), (m) => m[1])
export const replaceFieldRefs = (t: string, fn: (ref: string, expr: string, offset: number) => string) =>
  t.replace(templateField, (expr, ref: string, offset: number) => fn(ref, expr, offset))

export function adjacency(graph: Graph) {
  const byId = new Map(graph.nodes.map((i) => [i.id, i]))
  const incoming = new Map(graph.nodes.map(({ id }) => [id, [] as string[]]))
  const outgoing = new Map(graph.nodes.map(({ id }) => [id, [] as FlowEdge[]]))
  for (const e of graph.edges) {
    if (!incoming.has(e.to) || !outgoing.has(e.from)) continue
    incoming.get(e.to)!.push(e.from)
    outgoing.get(e.from)!.push(e)
  }
  return { byId, incoming, outgoing }
}

export function graphTopology(graph: Graph) {
  const { byId, incoming, outgoing } = adjacency(graph)
  const ordered = graph.nodes.filter(({ id }) => !incoming.get(id)!.length).map(({ id }) => id)
  const remaining = new Map(Array.from(incoming, ([id, ps]) => [id, ps.length]))
  for (const id of ordered) {
    for (const { to } of outgoing.get(id)!) {
      const c = remaining.get(to)! - 1
      remaining.set(to, c)
      if (!c) ordered.push(to)
    }
  }
  return { byId, ordered, incoming, outgoing }
}

export function analyzeParallelScopes(graph: Graph, adj = adjacency(graph)) {
  const { byId: nodes, outgoing } = adj
  const bodyOf = new Map<string, string>()
  const collectorOf = new Map<string, string>()
  const collectorByParallel = new Map<string, string>()
  let connectionError: string | undefined
  const claim = (map: Map<string, string>, k: string, owner: string, msg: string) => {
    const prev = map.get(k)
    if (!prev || prev === owner) return false
    connectionError ??= msg
    return true
  }
  for (const item of graph.nodes) {
    if (item.type !== 'parallel') continue
    const seen = new Set<string>()
    const queue = (outgoing.get(item.id) ?? []).filter((e) => e.port === 'next').map((e) => e.to)
    for (const id of queue) {
      if (seen.has(id)) continue
      seen.add(id)
      const cur = nodes.get(id)
      if (!cur) continue
      if (cur.type === 'parallel') connectionError ??= '并行遍历内不支持嵌套并行遍历'
      else if (cur.type === 'output') connectionError ??= '并行遍历内的结果需先经过汇总或计票，再连接到输出节点'
      else if (cur.type === 'vote' || cur.type === 'collect') {
        if (
          !claim(collectorOf, id, item.id, '汇总或计票节点只能承接一个并行遍历') &&
          !claim(collectorByParallel, item.id, id, '同一并行遍历只能连接一个汇总或计票节点')
        ) {
          collectorOf.set(id, item.id)
          collectorByParallel.set(item.id, id)
        }
      } else if (!claim(bodyOf, id, item.id, '并行遍历分支不能与另一个并行遍历汇合')) {
        bodyOf.set(id, item.id)
        for (const e of outgoing.get(id) ?? []) queue.push(e.to)
      }
    }
  }
  for (const e of graph.edges) {
    const owner = bodyOf.get(e.to) ?? collectorOf.get(e.to)
    if (owner && (e.from !== owner || e.port !== 'next') && bodyOf.get(e.from) !== owner)
      connectionError ??= '并行遍历内部节点不能直接接收外部连线'
  }
  let error = connectionError
  for (const item of graph.nodes)
    if (item.type === 'collect' && !collectorOf.has(item.id)) error ??= '汇总结果节点需连接在并行遍历下游'
  return { bodyOf, collectorOf, collectorByParallel, connectionError, error }
}

function commonParentIds(
  incoming: ReadonlyMap<string, string[]>,
  nodeId: string,
  collectorOf?: ReadonlyMap<string, string>
) {
  const parents = new Set<string>()
  let cur = nodeId
  while (incoming.get(cur)?.length === 1) {
    const [p] = incoming.get(cur)!
    if (p === nodeId || parents.has(p)) break
    parents.add(p)
    cur = collectorOf?.get(p) ?? p
  }
  return parents
}

export function parentsOf(graph: Graph, nodeId: string): FlowNode[] {
  const { byId, incoming, outgoing } = graphTopology(graph)
  const { collectorOf } = analyzeParallelScopes(graph, { byId, incoming, outgoing })
  return [...commonParentIds(incoming, nodeId, collectorOf)].map((id) => byId.get(id)!)
}

export function upstreamOf(graph: Graph, nodeId: string): FlowNode[] {
  const { incoming } = adjacency(graph)
  const seen = new Set([nodeId])
  const pending = [nodeId]
  for (const id of pending) {
    for (const p of incoming.get(id) ?? []) {
      if (!seen.has(p)) {
        seen.add(p)
        pending.push(p)
      }
    }
  }
  return graph.nodes.filter(({ id }) => id !== nodeId && seen.has(id))
}

export function zodMessage(error: unknown): string {
  const issue = error instanceof z.ZodError ? error.issues[0] : undefined
  if (!issue) return '格式不正确'
  const field = issue.path
    .map((p) => (typeof p === 'number' ? `[${p}]` : `.${String(p)}`))
    .join('')
    .replace(/^\./, '')
  const prefix = field ? `${field} ` : ''
  const map: Record<string, string> = {
    invalid_type: '类型无效',
    invalid_format: '格式无效',
    unrecognized_keys: '包含不支持的字段'
  }
  if (issue.code === 'too_small') return `${prefix}不能小于 ${issue.minimum}`
  if (issue.code === 'too_big') return `${prefix}不能大于 ${issue.maximum}`
  return prefix + (map[issue.code] ?? issue.message)
}

const isJson = (raw: string) => {
  try {
    JSON.parse(raw)
    return true
  } catch {
    return false
  }
}

export function validateWorkflow(graph: Graph, connectionsOnly = false): string | undefined {
  const { byId: nodes, ordered, incoming, outgoing } = graphTopology(graph)
  if (nodes.size !== graph.nodes.length) return '节点标识重复'
  const inputs = graph.nodes.filter((i) => i.type === 'input')
  if (inputs.length > 1 || (inputs.length && graph.nodes.some(isTrigger)))
    return '每条流程只允许一个输入入口，输入节点不能与触发器共用'
  if (graph.nodes.filter((i) => i.type === 'output').length > 1) return '每条流程只允许一个输出节点'
  const edgeIds = new Set<string>()
  for (const e of graph.edges) {
    const src = nodes.get(e.from)
    const dst = nodes.get(e.to)
    if (edgeIds.has(e.id) || !src || !dst || isEntry(dst) || src.type === 'output') return '连线端点无效'
    edgeIds.add(e.id)
    if (e.port === 'error' && src.type === 'condition') return '条件节点没有失败出口'
    if (!(e.port === 'error' ? !isEntry(src) : src.type === 'condition' ? e.port !== 'next' : e.port === 'next'))
      return '连线出口无效'
  }
  if (ordered.length !== nodes.size) return '流程不能包含环路'
  const roots = new Map<string, Set<string>>()
  for (const id of ordered) {
    const ps = incoming.get(id)!
    if (ps.length === 1) {
      roots.set(id, roots.get(ps[0])!)
      continue
    }
    const reach = new Set<string>(ps.length ? [] : [id])
    for (const p of ps) {
      for (const r of roots.get(p)!) {
        if (reach.has(r)) return '同一次运行中节点只能有一个入口'
        reach.add(r)
      }
    }
    roots.set(id, reach)
  }
  const scopes = analyzeParallelScopes(graph, { byId: nodes, incoming, outgoing })
  if (connectionsOnly) return scopes.connectionError
  if (scopes.connectionError) return scopes.connectionError
  if (!graph.nodes.length) return '请添加处理节点'
  const entries = executionEntries(graph)
  const entryIds = new Set(entries.map(({ id }) => id))
  if (!entries.length || ordered.filter((id) => !incoming.get(id)!.length).some((id) => !entryIds.has(id)))
    return '请将所有节点连接到有效入口'
  if (inputs[0] && new Set(inputs[0].fields.map((f) => f.key)).size !== inputs[0].fields.length)
    return '输入字段名称不能重复'
  const connected = new Set(graph.edges.map(({ from }) => from))
  if (entries.some((e) => isEntry(e) && !connected.has(e.id))) return '请为每个入口连接至少一个处理节点'
  if (scopes.error) return scopes.error
  for (const item of graph.nodes) {
    const parents = commonParentIds(incoming, item.id, scopes.collectorOf)
    const validRef = (f: string) => fieldSyntax.test(f) && parents.has(f.split('.')[0])
    const badRef = (...vs: string[]) => vs.flatMap(fieldRefs).some((f) => !validRef(f))
    const validPath = (raw: string) => isAbsoluteFilePath(raw) || Boolean(exactFieldRef(raw))
    const exprs =
      item.type === 'call'
        ? Object.values(item.args)
        : item.type === 'output'
          ? Object.values(item.fields)
          : item.type === 'parallel'
            ? [item.items]
            : item.type === 'vote'
              ? [scopes.collectorOf.has(item.id) ? (item.value ?? '') : item.items]
              : item.type === 'collect' || item.type === 'extract' || item.type === 'valueChange'
                ? [item.value]
                : []
    for (const expr of exprs) {
      if (badRef(expr)) return '只能引用当前路径的上游字段'
      if (!exactFieldRef(expr) && !isJson(expr)) return '请输入 JSON 值或选择上游字段'
    }
    if (item.type === 'extract') {
      if (badRef(item.mode, item.selector)) return '提取配置只能引用当前路径的上游字段'
      if (item.mode !== 'text' && item.mode !== 'json' && !exactFieldRef(item.mode))
        return '提取模式需选择文本、JSON 或上游字段'
      if (item.mode === 'json' && !fieldRefs(item.selector).length && !item.selector.trim().startsWith('$'))
        return 'JSONPath 必须以 $ 开头'
    }
    if (item.type === 'interval' && item.clock?.days && new Set(item.clock.days).size !== item.clock.days.length)
      return '星期不能重复'
    if (item.type === 'fileWatch' && (!isAbsoluteFilePath(item.path) || !item.events.length))
      return '请选择绝对路径和文件事件'
    if (item.type === 'system' && !item.events.length) return '请选择本机事件'
    if (item.type === 'condition') {
      const rules = item.group?.rules ?? [item]
      if (!rules.length || rules.some((r) => !validRef(r.field))) return '条件节点需要引用上游字段'
    }
    if (item.type === 'data') {
      if (badRef(...(item.mapping?.map((f) => f.value) ?? [item.value]))) return '设置数据只能引用上游字段'
      if (item.mapping) {
        const mapped = item.mapping.map((f) => f.key.trim())
        if (mapped.some((k) => !k || k.includes('.')) || new Set(mapped).size !== mapped.length)
          return '映射字段名称不能为空、重复或包含点号'
      } else if (!isJson(item.value)) return '设置数据需要有效的 JSON'
    }
    if (item.type === 'fileRead' || item.type === 'fileWrite') {
      if (!validPath(item.path.trim())) return '文件节点需要绝对路径或上游路径引用'
      if (badRef(item.path, ...(item.type === 'fileWrite' ? [item.content] : []))) return '文件节点只能引用上游字段'
      if (item.type === 'fileWrite' && item.format === 'json' && !isJson(item.content)) return '写入文件需要有效的 JSON'
    }
    if (item.type === 'fileCopy') {
      const paths = [item.source.trim(), item.destination.trim()]
      if (paths.some((p) => !validPath(p))) return '复制节点需要绝对路径或上游路径引用'
      if (badRef(...paths)) return '复制节点只能引用上游字段'
    }
    if (item.type === 'llm') {
      if (!item.prompt.trim()) return '请输入用户提示'
      if (badRef(item.system, item.prompt)) return '大模型节点只能引用上游字段'
    }
    if (item.type === 'notification') {
      if (!item.title.trim()) return '请输入通知标题'
      if (badRef(item.title, item.body)) return 'Windows 通知只能引用上游字段'
    }
    if (item.type === 'http' || item.type === 'httpPoll') {
      if (item.type === 'http' && badRef(item.url, item.body, ...item.headers.map((h) => h.value)))
        return 'HTTP 节点只能引用上游字段'
      try {
        if (item.type === 'httpPoll' || !exactFieldRef(item.url))
          parseHttpUrl(item.type === 'http' ? item.url.replace(templateField, 'placeholder') : item.url)
        new Headers(item.headers.map((h): [string, string] => [h.name, h.value]))
        if (item.type === 'http' && item.body && item.method !== 'GET' && item.method !== 'HEAD') JSON.parse(item.body)
      } catch {
        return item.type === 'http' ? '请检查 HTTP 请求的地址、请求头和 JSON 请求体' : '请检查 HTTP 轮询地址和请求头'
      }
      if (item.type === 'httpPoll' && item.jsonPath.trim() && !item.jsonPath.trim().startsWith('$'))
        return 'JSONPath 必须以 $ 开头'
    }
  }
}

export const validateConnections = (graph: Graph): string | undefined => validateWorkflow(graph, true)

const safeObjectKeys = (v: unknown): string[] =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v).filter((k) => /^[\w-]+$/.test(k)) : []

export function inferArrayItemKeys(graph: Graph, nodeId: string, expr: string): string[] {
  const ref = exactFieldRef(expr)
  const parents = parentsOf(graph, nodeId)
  if (parents.some((i) => i.type === 'fileWatch' && ref === `${i.id}.changes`)) return keys(fileChangeFields)
  const source = parents.find((i) => ref === `${i.id}.value`)
  try {
    const values: unknown = JSON.parse(source?.type === 'data' && !source.mapping ? source.value : expr)
    return safeObjectKeys(
      Array.isArray(values) ? values.find((v) => v && typeof v === 'object' && !Array.isArray(v)) : undefined
    )
  } catch {
    return []
  }
}

export function outputFields(item: FlowNode, lookup?: (id: string) => Graph | undefined, graph?: Graph) {
  if (item.type === 'input') return item.fields.map(({ key }) => ({ key, label: key }))
  if (item.type === 'call')
    return Object.keys((lookup?.(item.workflowId) && outputOf(lookup(item.workflowId)!)?.fields) ?? {}).map((key) => ({
      key,
      label: key
    }))
  if (item.type === 'parallel')
    return [
      { key: 'item', label: '当前项' },
      { key: 'index', label: '序号' },
      ...(graph ? inferArrayItemKeys(graph, item.id, item.items) : []).map((k) => ({
        key: `item.${k}`,
        label: `当前项 · ${k}`
      }))
    ]
  if (item.type === 'data') {
    const seen = new Set<string>()
    let rawKeys: string[] = []
    if (item.mapping) rawKeys = item.mapping.map((f) => f.key.trim()).filter((k) => /^[\w-]+$/.test(k))
    else
      try {
        rawKeys = safeObjectKeys(JSON.parse(item.value))
      } catch {
        /* 保持空提示 */
      }
    return [
      { key: 'value', label: '数据值' },
      ...rawKeys.filter((k) => !seen.has(k) && seen.add(k)).map((k) => ({ key: `value.${k}`, label: `数据值 · ${k}` }))
    ]
  }
  return Object.entries(specs[item.type][2] ?? {}).map(([key, label]) => ({ key, label }))
}

export function readField(outputs: Record<string, unknown>, targetPath: string): unknown {
  let result: unknown = outputs
  for (const part of targetPath.split('.')) {
    if (result === null || typeof result !== 'object' || !Object.hasOwn(result, part)) return undefined
    result = (result as Record<string, unknown>)[part]
  }
  return result
}

const requiredField = (outputs: Record<string, unknown>, p: string) => {
  const v = readField(outputs, p)
  if (v === undefined) throw new Error(`上游字段不存在：${p}`)
  return v
}
export const renderTemplate = (t: string, outputs: Record<string, unknown>) =>
  replaceFieldRefs(t, (ref) => {
    const v = requiredField(outputs, ref)
    return typeof v === 'string' ? v : JSON.stringify(v)
  })
export function renderJson(value: unknown, outputs: Record<string, unknown>): unknown {
  if (typeof value === 'string') {
    const f = exactFieldRef(value)
    return f ? requiredField(outputs, f) : renderTemplate(value, outputs)
  }
  if (Array.isArray(value)) return value.map((i) => renderJson(i, outputs))
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, i]) => [k, renderJson(i, outputs)]))
  return value
}
export const renderExpression = (expr: string, outputs: Record<string, unknown>) =>
  renderJson(exactFieldRef(expr) ? expr : JSON.parse(expr), outputs)

export function evaluate(item: Rule, value: unknown): boolean {
  if (item.operator === 'exists') return value !== undefined && value !== null
  let expected: unknown = item.value
  try {
    expected = JSON.parse(item.value)
  } catch {
    /* 未加引号的文本按字符串比较 */
  }
  if (item.operator === 'eq') return value === expected
  if (item.operator === 'ne') return value !== expected
  if (item.operator === 'contains' || item.operator === 'startsWith' || item.operator === 'endsWith')
    return (
      typeof value === 'string' &&
      value[item.operator === 'contains' ? 'includes' : item.operator](
        typeof expected === 'string' ? expected : item.value
      )
    )
  if (typeof value !== 'number' || typeof expected !== 'number') return false
  return { gt: value > expected, gte: value >= expected, lt: value < expected, lte: value <= expected }[item.operator]
}
