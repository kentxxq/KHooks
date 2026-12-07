import {
  conversions,
  fileEvents,
  methods,
  parameterTypes,
  systemEvents,
  type FlowNode,
  type Rule
} from '../../../../shared/workflow'

export type VariableField = { id: string; label: string }
export type Option = { value: string; label: string }
export const toOpts = (entries: Record<string, string>): Option[] =>
  Object.entries(entries).map(([value, label]) => ({ value, label }))
export const typeOptions = parameterTypes.map((value) => ({
  value,
  label: { string: '文本', number: '数字', boolean: '布尔', object: '对象', array: '数组', json: '任意 JSON' }[value]
}))
export const formatOptions = toOpts({ text: '文本', json: 'JSON' })
export const comparisonOptions = toOpts({
  eq: '等于',
  ne: '不等于',
  gt: '大于',
  gte: '大于等于',
  lt: '小于',
  lte: '小于等于',
  exists: '存在',
  contains: '包含',
  startsWith: '开头是',
  endsWith: '结尾是'
})
export const conversionOptions = toOpts(conversions)
export const methodOptions = methods.map((v) => ({ value: v, label: v }))
export const scheduleModeOptions = toOpts({ interval: '固定间隔', daily: '每天', weekly: '每周' })
export const extractModeOptions = toOpts({ text: '文本 / 正则', json: 'JSON (JSONPath)' })
export const dataModeOptions = toOpts({ mapping: '字段映射', json: 'JSON' })
export const matchModeOptions = toOpts({ all: '全部满足', any: '任一满足' })
export const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

type ShowFn = (n: FlowNode, inC: boolean) => boolean
export type FieldSpec =
  | {
      kind: 'var' | 'text'
      key: string
      id: string
      label: string | ((n: FlowNode, extVar: boolean) => string)
      rows?: number
      maxlength?: number
      code?: boolean
      expandable?: boolean
      show?: ShowFn
    }
  | { kind: 'number'; key: string; id: string; label: string; min: number; max: number }
  | { kind: 'select'; key: string; id: string; label: string; items: Option[] }
  | { kind: 'path'; key: string; id: string; label: string; variable?: boolean }
  | { kind: 'copyPath'; key: 'source' | 'destination'; id: string; label: string }
  | {
      kind: 'checkbox'
      key: string
      label: string
      checked?: (n: FlowNode) => boolean
      disabled?: (n: FlowNode) => boolean
      show?: ShowFn
    }
  | { kind: 'checks'; key: string; items: Option[] }

const fVar = (
  key: string,
  id: string,
  label: string | ((n: FlowNode, v: boolean) => string),
  ex: Record<string, unknown> = {}
): FieldSpec => ({ kind: 'var', key, id, label, ...ex })
const fSel = (key: string, id: string, label: string, items: Option[]): FieldSpec => ({
  kind: 'select',
  key,
  id,
  label,
  items
})
const fPath = (key: string, id: string, label: string, variable?: boolean): FieldSpec => ({
  kind: 'path',
  key,
  id,
  label,
  variable
})
const fChk = (key: string, label: string, ex: Record<string, unknown> = {}): FieldSpec => ({
  kind: 'checkbox',
  key,
  label,
  ...ex
})

export const nodeFields: Partial<Record<FlowNode['type'], FieldSpec[]>> = {
  delay: [{ kind: 'number', key: 'seconds', id: 'delay-seconds', label: '等待秒数', min: 1, max: 86400 }],
  notification: [
    fVar('title', 'notification-title', '通知标题', { maxlength: 100 }),
    fVar('body', 'notification-body', '通知正文', { rows: 4, maxlength: 1000, expandable: true })
  ],
  fileWatch: [
    fSel('target', 'watch-target', '监听类型', toOpts({ file: '单个文件', directory: '目录' })),
    fChk('recursive', '递归监听', { show: (n: FlowNode) => n.type === 'fileWatch' && n.target === 'directory' }),
    fPath('path', 'local-path', '路径'),
    { kind: 'checks', key: 'events', items: toOpts(fileEvents) }
  ],
  fileRead: [fPath('path', 'local-path', '路径', true), fSel('format', 'content-format', '文件格式', formatOptions)],
  fileWrite: [
    fPath('path', 'local-path', '路径', true),
    fSel('format', 'content-format', '文件格式', formatOptions),
    fVar('content', 'file-content', '写入内容', { rows: 4, code: true })
  ],
  fileCopy: [
    { kind: 'copyPath', key: 'source', id: 'copy-source', label: '源路径' },
    { kind: 'copyPath', key: 'destination', id: 'copy-destination', label: '目标路径' },
    fChk('overwrite', '覆盖', {
      checked: (n: FlowNode) => n.type === 'fileCopy' && (n.overwrite || n.mirror),
      disabled: (n: FlowNode) => n.type === 'fileCopy' && n.mirror
    }),
    fChk('mirror', '完整镜像（删除目标多余项）')
  ],
  llm: [
    fSel('format', 'content-format', '输出格式', formatOptions),
    fVar('system', 'llm-system', '系统提示', { rows: 3, maxlength: 32000 }),
    fVar('prompt', 'llm-prompt', '用户提示', { rows: 4, maxlength: 32000 })
  ],
  system: [{ kind: 'checks', key: 'events', items: toOpts(systemEvents) }],
  parallel: [fVar('items', 'array-items', '输入数组')],
  collect: [fVar('value', 'collect-value', '汇总值')],
  valueChange: [fVar('value', 'source-value', '输入值')],
  vote: [
    fVar('value', 'vote-value', '计票值', { show: (_n: FlowNode, c: boolean) => c }),
    fVar('items', 'array-items', '输入数组', { show: (_n: FlowNode, c: boolean) => !c }),
    { kind: 'text', key: 'field', id: 'vote-field', label: '计票字段', show: (_n, c) => !c }
  ],
  extract: [
    fVar('value', 'source-value', '输入值'),
    fVar('selector', 'extract-selector', (n, v) =>
      v ? 'JSONPath 或正则捕获组' : n.type === 'extract' && n.mode === 'json' ? 'JSONPath' : '正则捕获组'
    ),
    fSel('check', 'extract-check', '校验', toOpts({ none: '无', ipv4: 'IPv4' }))
  ],
  http: [
    fSel('method', 'http-method', '请求方法', methodOptions),
    fVar('url', 'http-url', '请求地址', { maxlength: 4000 }),
    fVar('body', 'http-body', 'JSON 请求体', {
      rows: 4,
      maxlength: 32000,
      code: true,
      show: (n: FlowNode) => n.type === 'http' && n.method !== 'GET' && n.method !== 'HEAD'
    })
  ],
  httpPoll: [
    { kind: 'text', key: 'url', id: 'http-url', label: '请求地址', maxlength: 4000 },
    { kind: 'text', key: 'jsonPath', id: 'poll-path', label: 'JSONPath', maxlength: 200 }
  ]
}

export type Cell = {
  kind: 'input' | 'var' | 'select'
  id?: string
  label?: string
  aria?: string
  val: string
  max?: number
  fieldPath?: boolean
  items?: Option[]
  onInput?: (v: string) => void
  onChange?: (v: string) => void
}
export type ListSpec = {
  header?: string
  rowCls?: string
  addLabel: string
  limit: number
  onAdd: () => void
  rows: { key: string | number; cells: Cell[]; canRemove: boolean; onRemove: () => void; iconRemove?: boolean }[]
}

export const clampNumber = (value: unknown, fallback: number, min: number, max: number) => {
  const num = Number(value)
  return Number.isFinite(num) ? Math.min(max, Math.max(min, Math.trunc(num))) : fallback
}
export const toggleListItem = <T>(items: readonly T[], value: T, checked: boolean) =>
  checked ? (items.includes(value) ? [...items] : [...items, value]) : items.filter((item) => item !== value)
const nextKey = (used: Iterable<string>) => {
  const set = new Set(used)
  let i = set.size + 1
  while (set.has(`field${i}`)) i++
  return `field${i}`
}

const cIn = (val: string, onInput: (v: string) => void, ex: Partial<Cell> = {}): Cell => ({
  kind: 'input',
  val,
  onInput,
  ...ex
})
const cVar = (id: string, val: string, onInput: (v: string) => void, ex: Partial<Cell> = {}): Cell => ({
  kind: 'var',
  id,
  val,
  onInput,
  ...ex
})
const cSel = (val: string, items: Option[], onInput: (v: string) => void, ex: Partial<Cell> = {}): Cell => ({
  kind: 'select',
  val,
  items,
  onInput,
  ...ex
})

export function buildListSpec(
  n: FlowNode,
  emitChange: (node: FlowNode) => void,
  setOutputKey: (key: string, next: string) => void,
  setCondRules: (rules: Rule[], match?: 'all' | 'any') => void
): ListSpec | undefined {
  const upd = <T>(key: string, items: T[], idx: number, patch: Partial<T>) =>
    emitChange({ ...n, [key]: items.map((item, i) => (i === idx ? { ...item, ...patch } : item)) } as FlowNode)
  const del = <T>(key: string, items: T[], idx: number) =>
    emitChange({ ...n, [key]: items.filter((_, k) => k !== idx) } as FlowNode)
  if (n.type === 'input')
    return {
      addLabel: '添加输入',
      limit: 50,
      onAdd: () =>
        emitChange({ ...n, fields: [...n.fields, { key: nextKey(n.fields.map((f) => f.key)), type: 'json' }] }),
      rows: n.fields.map((f, i) => ({
        key: i,
        canRemove: true,
        onRemove: () => del('fields', n.fields, i),
        cells: [
          cIn(f.key, (v) => upd('fields', n.fields, i, { key: v }), { aria: `输入字段 ${i + 1}` }),
          cSel(f.type, typeOptions, (v) => upd('fields', n.fields, i, { type: v as typeof f.type }), {
            aria: `输入类型 ${i + 1}`
          })
        ]
      }))
    }
  if (n.type === 'output')
    return {
      addLabel: '添加输出',
      limit: 50,
      onAdd: () => setOutputKey('', nextKey(Object.keys(n.fields))),
      rows: Object.entries(n.fields).map(([key, expr], i) => ({
        key,
        canRemove: true,
        onRemove: () => setOutputKey(key, ''),
        cells: [
          { kind: 'input', aria: `输出字段 ${i + 1}`, val: key, onChange: (v) => setOutputKey(key, v.trim() || key) },
          cVar(`output-${i}`, expr, (v) => emitChange({ ...n, fields: { ...n.fields, [key]: v } }), {
            aria: `输出值 ${key}`
          })
        ]
      }))
    }
  if (n.type === 'data' && n.mapping) {
    const m = n.mapping
    return {
      addLabel: '添加字段',
      limit: 50,
      onAdd: () => emitChange({ ...n, mapping: [...m, { key: '', value: '', convert: 'keep' }] }),
      rows: m.map((f, i) => ({
        key: i,
        canRemove: true,
        onRemove: () => del('mapping', m, i),
        cells: [
          cIn(f.key, (v) => upd('mapping', m, i, { key: v }), { aria: `字段名称 ${i + 1}`, max: 200 }),
          cVar(`mapping-value-${i}`, f.value, (v) => upd('mapping', m, i, { value: v }), {
            aria: `字段值 ${i + 1}`,
            max: 32000
          }),
          cSel(f.convert, conversionOptions, (v) => upd('mapping', m, i, { convert: v as keyof typeof conversions }), {
            aria: `字段类型 ${i + 1}`
          })
        ]
      }))
    }
  }
  if (n.type === 'condition') {
    const rules = n.group?.rules ?? [{ field: n.field, operator: n.operator, value: n.value }]
    const updRule = (i: number, patch: Partial<Rule>) =>
      setCondRules(rules.map((r, k) => (k === i ? { ...r, ...patch } : r)))
    return {
      addLabel: '添加条件',
      limit: 20,
      onAdd: () => setCondRules([...rules, { field: '', operator: 'eq', value: '' }]),
      rows: rules.map((r, i) => ({
        key: i,
        canRemove: rules.length > 1,
        onRemove: () => setCondRules(rules.filter((_, k) => k !== i)),
        cells: [
          cVar(`condition-field-${i}`, r.field, (v) => updRule(i, { field: v }), {
            label: '上游字段',
            aria: '上游字段',
            max: 300,
            fieldPath: true
          }),
          cSel(r.operator, comparisonOptions, (v) => updRule(i, { operator: v as Rule['operator'] }), {
            id: `operator-${i}`,
            label: '运算符'
          }),
          ...(r.operator === 'exists'
            ? []
            : [cIn(r.value, (v) => updRule(i, { value: v }), { id: `compare-value-${i}`, label: '比较值', max: 2000 })])
        ]
      }))
    }
  }
  if (n.type === 'http' || n.type === 'httpPoll')
    return {
      header: '请求头',
      rowCls: 'grid grid-cols-[1fr_1fr_auto] gap-1',
      addLabel: '添加',
      limit: 30,
      onAdd: () => emitChange({ ...n, headers: [...n.headers, { name: '', value: '' }] }),
      rows: n.headers.map((h, i) => ({
        key: i,
        canRemove: true,
        iconRemove: true,
        onRemove: () => del('headers', n.headers, i),
        cells: [
          cIn(h.name, (v) => upd('headers', n.headers, i, { name: v }), { aria: `请求头名称 ${i + 1}`, max: 100 }),
          n.type === 'httpPoll'
            ? cIn(h.value, (v) => upd('headers', n.headers, i, { value: v }), { aria: `请求头值 ${i + 1}`, max: 4000 })
            : cVar(`http-header-value-${i}`, h.value, (v) => upd('headers', n.headers, i, { value: v }), {
                aria: `请求头值 ${i + 1}`,
                max: 4000
              })
        ]
      }))
    }
  return undefined
}
