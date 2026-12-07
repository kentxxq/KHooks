<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useToast } from '@nuxt/ui/composables/useToast'
import {
  analyzeParallelScopes,
  inferArrayItemKeys,
  inputOf,
  isEntry,
  nodeLabel,
  outputFields,
  parentsOf,
  validateWorkflow,
  type FlowNode,
  type Graph,
  type Rule
} from '../../../shared/workflow'
import {
  allWorkflows,
  btnGhost,
  btnOut,
  btnOutline,
  desktop,
  entryOptions,
  errorMessage,
  findWorkflow,
  useDesktop
} from '../model'
import VariableInput from './VariableInput.vue'
import {
  buildListSpec,
  clampNumber,
  dataModeOptions,
  extractModeOptions,
  matchModeOptions,
  nodeFields,
  scheduleModeOptions,
  toggleListItem,
  typeOptions,
  weekdays,
  type FieldSpec,
  type Option,
  type VariableField
} from './node-config/schemas'

const props = defineProps<{ node: FlowNode; graph: Graph; readonly: boolean }>()
const emit = defineEmits<{ change: [node: FlowNode] }>()
const toast = useToast()
const store = useDesktop()
const lookup = (id: string) => findWorkflow(id, store.data?.workflows)
const change = <N extends FlowNode>(node: N, patch: Partial<N>) => emit('change', { ...node, ...patch })
const setKey = (key: string, val: unknown) => emit('change', { ...props.node, [key]: val } as FlowNode)
const rec = computed(() => props.node as unknown as Record<string, unknown>)

const variableFields = computed<VariableField[]>((prev) => {
  const fields = parentsOf(props.graph, props.node.id).flatMap((node, index, parents) => {
    const next = parents[index - 1] ?? props.node
    const failure = props.graph.edges.some((e) => e.from === node.id && e.to === next.id && e.port === 'error')
    const items = failure
      ? [
          { key: 'error.message', label: '错误消息' },
          { key: 'error.attempts', label: '尝试次数' },
          ...(node.type === 'http' ? [{ key: 'error.status', label: 'HTTP 状态码' }] : [])
        ]
      : outputFields(node, lookup, props.graph)
    const label = nodeLabel(props.graph, node)
    return items.map((f) => ({ id: `${node.id}.${f.key}`, label: `${label}-${f.label}`.replace(/\s+/g, '') }))
  })
  return prev?.length === fields.length && fields.every((f, i) => f.id === prev[i].id && f.label === prev[i].label)
    ? prev
    : fields
})
const nodeOutputs = computed(() => outputFields(props.node, lookup, props.graph))
type Action = Extract<FlowNode, { retry?: unknown }>
// 条件节点只有「是/否」出口且运行期不会失败,不提供重试配置。
const actionNode = computed(() =>
  isEntry(props.node) || props.node.type === 'condition' || props.node.type === 'output'
    ? undefined
    : (props.node as Action)
)
const inCollector = computed(() => analyzeParallelScopes(props.graph).collectorOf.has(props.node.id))
const activeFields = computed(() =>
  (nodeFields[props.node.type] ?? []).filter((f) => !('show' in f && f.show) || f.show(props.node, inCollector.value))
)
const callTarget = computed(() => (props.node.type === 'call' ? lookup(props.node.workflowId) : undefined))
const callEntries = computed(() => (callTarget.value ? entryOptions(callTarget.value) : []))
const workflowOptions = computed(() => {
  const list = allWorkflows(store.data?.workflows)
  if (callTarget.value && !list.some(({ id }) => id === callTarget.value?.id)) list.push(callTarget.value)
  return list
    .filter((f) => !validateWorkflow(f) && !('id' in props.graph && f.id === props.graph.id))
    .map((f) => ({ label: f.name, value: f.id }))
})
const voteSuggestions = computed(() =>
  props.node.type === 'vote' && !inCollector.value
    ? inferArrayItemKeys(props.graph, props.node.id, props.node.items)
    : []
)
const extractModeVar = ref(false)
watch(
  () => (props.node.type === 'extract' ? props.node.mode : ''),
  (m) => {
    if (m !== 'text' && m !== 'json') extractModeVar.value = true
  },
  { immediate: true }
)

async function pickPath(field: string, target: 'file' | 'directory' | 'write') {
  const id = props.node.id
  try {
    const picked = await desktop.pickPath(target)
    if (picked !== undefined && props.node.id === id) setKey(field, picked)
  } catch (cause) {
    toast.add({ title: errorMessage(cause), color: 'error' })
  }
}

function selectWorkflow(id: string) {
  const n = props.node
  if (n.type !== 'call' || id === n.workflowId) return
  const t = lookup(id)
  if (t)
    change(n, {
      workflowId: id,
      entryNodeId: undefined,
      args: Object.fromEntries((inputOf(t)?.fields ?? []).map(({ key }) => [key, n.args[key] ?? 'null']))
    })
}

function setOutputKey(key: string, next: string) {
  const n = props.node
  if (n.type !== 'output' || key === next) return
  if (next && (!/^[\w-]{1,80}$/.test(next) || Object.hasOwn(n.fields, next)))
    return void toast.add({ title: '输出字段名称无效或已存在', color: 'error' })
  const entries = Object.entries(n.fields).filter(([name]) => name !== key)
  if (next) entries.push([next, n.fields[key] ?? 'null'])
  change(n, { fields: Object.fromEntries(entries) })
}

type DataMapping = Extract<FlowNode, { type: 'data' }>['mapping']
function setDataMode(mode: 'json' | 'mapping') {
  const n = props.node
  if (n.type !== 'data') return
  if (mode === 'json' && n.mapping) {
    const hasRows =
      (!n.value.trim() || n.value.trim() === '{}' || n.value.trim() === 'null') && n.mapping.some((f) => f.key.trim())
    const value = hasRows
      ? JSON.stringify(
          Object.fromEntries(n.mapping.filter((f) => f.key.trim()).map((f) => [f.key.trim(), f.value])),
          null,
          2
        )
      : n.value
    return change(n, { mapping: undefined, value })
  }
  if (mode === 'mapping' && !n.mapping) {
    let mapping: NonNullable<DataMapping> = [{ key: '', value: '', convert: 'keep' }]
    try {
      const parsed: unknown = JSON.parse(n.value)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length)
        mapping = Object.entries(parsed).map(([key, v]) => ({
          key,
          value: typeof v === 'string' ? v : JSON.stringify(v),
          convert:
            typeof v === 'number'
              ? 'number'
              : typeof v === 'boolean'
                ? 'boolean'
                : typeof v === 'string'
                  ? 'keep'
                  : 'text'
        }))
    } catch {
      /* 非法 JSON 时保持默认空行 */
    }
    change(n, { mapping })
  }
}

function formatDataJson() {
  if (props.node.type !== 'data') return
  try {
    change(props.node, { value: JSON.stringify(JSON.parse(props.node.value), null, 2) })
  } catch {
    toast.add({ title: 'JSON 格式无效，无法格式化', color: 'error' })
  }
}

const setCondRules = (
  rules: Rule[],
  match = props.node.type === 'condition' ? (props.node.group?.match ?? 'all') : 'all'
) =>
  props.node.type === 'condition' &&
  change(props.node, rules.length === 1 && !props.node.group ? rules[0] : { group: { match, rules } })
const setClockMode = (mode: unknown) =>
  props.node.type === 'interval' &&
  change(props.node, {
    clock:
      mode === 'interval'
        ? undefined
        : {
            time: props.node.clock?.time ?? '09:00',
            days: mode === 'weekly' ? (props.node.clock?.days ?? [1]) : undefined
          }
  })
const toggleDay = (idx: number, checked: boolean) => {
  if (props.node.type !== 'interval' || !props.node.clock?.days) return
  const days = toggleListItem(props.node.clock.days, idx, checked)
  if (days.length) change(props.node, { clock: { ...props.node.clock, days: days.sort() } })
}

const fieldText = (f: FieldSpec) =>
  'label' in f ? (typeof f.label === 'function' ? f.label(props.node, extractModeVar.value) : f.label) : ''
const varBind = (id: string, label: string, val: unknown, extra = {}) => ({
  id,
  label,
  modelValue: String(val ?? ''),
  fields: variableFields.value,
  readonly: props.readonly,
  ...extra
})
const inpBind = (id: string | undefined, val: unknown, extra = {}) => ({
  id,
  class: 'w-full',
  modelValue: String(val ?? ''),
  disabled: props.readonly,
  ...extra
})
const numBind = (id: string, val: unknown, min: number, max: number) => ({
  id,
  type: 'number' as const,
  class: 'w-full',
  min,
  max,
  modelValue: Number(val),
  disabled: props.readonly
})
const selBind = (id: string | undefined, items: Option[] | undefined, val: unknown, extra = {}) => ({
  id,
  class: 'w-full',
  items,
  modelValue: val as string | undefined,
  disabled: props.readonly,
  ...extra
})
const onSelect = (f: FieldSpec, val: unknown) =>
  emit('change', {
    ...props.node,
    [f.key]: val,
    ...(props.node.type === 'fileWatch' && f.key === 'target' ? { path: '', recursive: false } : {})
  } as FlowNode)
const listSpec = computed(() => buildListSpec(props.node, (n) => emit('change', n), setOutputKey, setCondRules))
const pickKind = () =>
  props.node.type === 'fileWatch' ? props.node.target : props.node.type === 'fileRead' ? 'file' : 'write'
const toggleExtractMode = () => {
  extractModeVar.value = !extractModeVar.value
  if (
    !extractModeVar.value &&
    props.node.type === 'extract' &&
    props.node.mode !== 'text' &&
    props.node.mode !== 'json'
  )
    change(props.node, { mode: 'text' })
}
</script>

<template>
  <div class="stack mt-3.5">
    <template v-for="f in activeFields" :key="f.key + (f.kind === 'checkbox' ? f.label : '')">
      <label v-if="'id' in f && !(f.kind === 'var' && f.expandable)" :for="f.id" class="lbl">{{ fieldText(f) }}</label>
      <VariableInput
        v-if="f.kind === 'var'"
        v-bind="
          varBind(f.id, fieldText(f), rec[f.key], {
            rows: f.rows,
            maxlength: f.maxlength,
            expandable: f.expandable,
            class: f.code ? 'font-mono' : ''
          })
        "
        @update:model-value="setKey(f.key, $event)"
      />
      <UInput
        v-else-if="f.kind === 'text'"
        v-bind="inpBind(f.id, rec[f.key], { maxlength: f.maxlength })"
        @update:model-value="setKey(f.key, String($event))"
      />
      <UInput
        v-else-if="f.kind === 'number'"
        v-bind="numBind(f.id, rec[f.key], f.min, f.max)"
        @update:model-value="setKey(f.key, clampNumber($event, Number(rec[f.key]), f.min, f.max))"
      />
      <USelect
        v-else-if="f.kind === 'select'"
        v-bind="selBind(f.id, f.items, rec[f.key])"
        @update:model-value="onSelect(f, $event)"
      />
      <div v-else-if="f.kind === 'path'" class="row">
        <VariableInput
          v-if="f.variable"
          v-bind="varBind(f.id, f.label, rec[f.key], { maxlength: 4096, class: 'w-full' })"
          @update:model-value="setKey(f.key, $event)"
        />
        <UInput
          v-else
          v-bind="inpBind(f.id, rec[f.key], { maxlength: 4096 })"
          @update:model-value="setKey(f.key, String($event))"
        />
        <UButton v-if="!readonly" v-bind="btnOut" @click="pickPath(f.key, pickKind())">选择</UButton>
      </div>
      <template v-else-if="f.kind === 'copyPath'">
        <VariableInput
          v-bind="varBind(f.id, f.label, rec[f.key], { maxlength: 4096 })"
          @update:model-value="setKey(f.key, $event)"
        />
        <div v-if="!readonly" class="row">
          <UButton v-bind="btnOut" @click="pickPath(f.key, f.key === 'source' ? 'file' : 'write')">选择文件</UButton>
          <UButton v-bind="btnOut" @click="pickPath(f.key, 'directory')">选择目录</UButton>
        </div>
      </template>
      <UCheckbox
        v-else-if="f.kind === 'checkbox'"
        :label="f.label"
        :model-value="f.checked ? f.checked(node) : Boolean(rec[f.key])"
        :disabled="readonly || Boolean(f.disabled?.(node))"
        @update:model-value="setKey(f.key, Boolean($event))"
      />
      <div v-else-if="f.kind === 'checks'" class="stack">
        <UCheckbox
          v-for="opt in f.items"
          :key="opt.value"
          :label="opt.label"
          :model-value="(rec[f.key] as unknown[]).includes(opt.value)"
          :disabled="readonly"
          @update:model-value="setKey(f.key, toggleListItem(rec[f.key] as unknown[], opt.value, Boolean($event)))"
        />
      </div>
    </template>

    <template v-if="node.type === 'interval'">
      <label for="schedule-mode" class="lbl">定时模式</label>
      <USelect
        v-bind="
          selBind(
            'schedule-mode',
            scheduleModeOptions,
            node.clock ? (node.clock.days ? 'weekly' : 'daily') : 'interval'
          )
        "
        @update:model-value="setClockMode"
      />
      <template v-if="node.clock">
        <label for="clock-time" class="lbl">执行时间</label>
        <UInput
          v-bind="inpBind('clock-time', node.clock.time, { type: 'time', class: '' })"
          @update:model-value="change(node, { clock: { ...node.clock, time: String($event) || node.clock.time } })"
        />
        <div v-if="node.clock.days" class="stack mt-2.5">
          <UCheckbox
            v-for="(day, idx) in weekdays"
            :key="day"
            :label="day"
            :model-value="node.clock.days.includes(idx)"
            :disabled="readonly || (node.clock.days.length === 1 && node.clock.days.includes(idx))"
            @update:model-value="toggleDay(idx, Boolean($event))"
          />
        </div>
      </template>
      <template v-else>
        <label for="interval" class="lbl">运行间隔（秒）</label>
        <UInput
          v-bind="numBind('interval', node.seconds, 1, 86400)"
          @update:model-value="change(node, { seconds: clampNumber($event, node.seconds, 1, 86400) })"
        />
      </template>
    </template>

    <template v-if="node.type === 'extract'">
      <div class="row-between">
        <label for="extract-mode" class="lbl">提取模式</label>
        <UButton v-if="!readonly" v-bind="btnGhost" @click="toggleExtractMode">{{
          extractModeVar ? '固定选项' : '引用变量'
        }}</UButton>
      </div>
      <VariableInput
        v-if="extractModeVar"
        v-bind="varBind('extract-mode', '提取模式', node.mode)"
        @update:model-value="change(node, { mode: $event })"
      />
      <USelect
        v-else
        v-bind="selBind('extract-mode', extractModeOptions, node.mode === 'json' ? 'json' : 'text')"
        @update:model-value="change(node, { mode: String($event) })"
      />
    </template>

    <div
      v-if="node.type === 'vote' && !inCollector && !readonly && voteSuggestions.length"
      class="flex flex-wrap gap-1"
    >
      <UButton
        v-for="key in voteSuggestions"
        :key="key"
        size="xs"
        :color="node.field === key ? 'primary' : 'neutral'"
        :variant="node.field === key ? 'soft' : 'outline'"
        @click="change(node, { field: key })"
        >{{ key }}</UButton
      >
    </div>

    <template v-if="node.type === 'call'">
      <div v-if="callEntries.length > 1 || node.entryNodeId" class="stack mt-2">
        <label for="call-entry" class="lbl">调用入口</label>
        <USelect
          v-bind="selBind('call-entry', callEntries, node.entryNodeId)"
          @update:model-value="change(node, { entryNodeId: $event as string })"
        />
        <UButton
          v-if="node.entryNodeId && callEntries.length === 1 && !readonly"
          v-bind="btnGhost"
          @click="change(node, { entryNodeId: undefined })"
          >使用唯一入口</UButton
        >
      </div>
      <template v-if="!callTarget">
        <label for="call-workflow" class="lbl">子工作流</label>
        <USelect
          v-bind="selBind('call-workflow', workflowOptions, node.workflowId || undefined)"
          @update:model-value="selectWorkflow(String($event))"
        />
      </template>
      <RouterLink v-else :to="{ name: 'editor', params: { id: callTarget.id } }" class="text-link"
        >查看子工作流</RouterLink
      >
      <div v-for="field in callTarget ? inputOf(callTarget)?.fields : []" :key="field.key" class="stack mt-2">
        <label :for="'call-' + field.key" class="lbl"
          >{{ field.key }}（{{ typeOptions.find(({ value }) => value === field.type)?.label }}）</label
        >
        <VariableInput
          v-bind="varBind('call-' + field.key, field.key, node.args[field.key] ?? 'null')"
          @update:model-value="change(node, { args: { ...node.args, [field.key]: $event } })"
        />
      </div>
    </template>

    <template v-if="node.type === 'data'">
      <label for="data-mode" class="lbl">数据模式</label>
      <USelect
        v-bind="selBind('data-mode', dataModeOptions, node.mapping ? 'mapping' : 'json')"
        @update:model-value="setDataMode($event as 'json' | 'mapping')"
      />
      <template v-if="!node.mapping">
        <VariableInput
          v-bind="
            varBind('data-value', 'JSON 值', node.value, {
              rows: 6,
              maxlength: 32000,
              expandable: true,
              class: 'font-mono'
            })
          "
          @update:model-value="change(node, { value: $event })"
        />
        <UButton v-if="!readonly" v-bind="btnOutline" class="w-fit" @click="formatDataJson">格式化 JSON</UButton>
      </template>
    </template>

    <template v-if="node.type === 'condition' && node.group">
      <label for="condition-match" class="lbl">匹配方式</label>
      <USelect
        v-bind="selBind('condition-match', matchModeOptions, node.group.match)"
        @update:model-value="setCondRules(node.group.rules, $event as 'all' | 'any')"
      />
    </template>

    <template v-if="listSpec">
      <div v-if="listSpec.header" class="row-between mt-2.5">
        <h3>{{ listSpec.header }}</h3>
        <UButton
          v-if="!readonly"
          v-bind="btnGhost"
          icon="i-lucide-plus"
          :disabled="listSpec.rows.length >= listSpec.limit"
          @click="listSpec.onAdd"
          >{{ listSpec.addLabel }}</UButton
        >
      </div>
      <div v-for="r in listSpec.rows" :key="r.key" :class="listSpec.rowCls">
        <template v-for="(c, ci) in r.cells" :key="ci">
          <label v-if="c.label && c.id" :for="c.id" class="lbl">{{ c.label }}</label>
          <VariableInput
            v-if="c.kind === 'var'"
            v-bind="varBind(c.id!, c.aria ?? c.label ?? '', c.val, { maxlength: c.max, fieldPath: c.fieldPath })"
            @update:model-value="c.onInput?.($event)"
          />
          <USelect
            v-else-if="c.kind === 'select'"
            v-bind="selBind(c.id, c.items, c.val, { 'aria-label': c.aria })"
            @update:model-value="c.onInput?.(String($event))"
          />
          <UInput
            v-else
            v-bind="inpBind(c.id, c.val, { 'aria-label': c.aria, maxlength: c.max })"
            @update:model-value="c.onInput?.(String($event))"
            @change="c.onChange?.(($event.target as HTMLInputElement).value)"
          />
        </template>
        <UButton
          v-if="!readonly && r.canRemove && r.iconRemove"
          color="neutral"
          variant="ghost"
          icon="i-lucide-x"
          aria-label="删除请求头"
          @click="r.onRemove"
        />
        <UButton v-else-if="!readonly && r.canRemove" v-bind="btnGhost" @click="r.onRemove">{{
          node.type === 'condition' ? '删除条件' : '删除字段'
        }}</UButton>
      </div>
      <UButton
        v-if="!readonly && !listSpec.header"
        v-bind="btnOutline"
        :disabled="listSpec.rows.length >= listSpec.limit"
        @click="listSpec.onAdd"
        >{{ listSpec.addLabel }}</UButton
      >
    </template>

    <template v-if="actionNode">
      <div class="row-between mt-2.5">
        <label for="retry-toggle" class="lbl">失败后重试</label>
        <USwitch
          id="retry-toggle"
          :model-value="Boolean(actionNode.retry)"
          :disabled="readonly"
          @update:model-value="change(actionNode, { retry: $event ? { count: 1, seconds: 1 } : undefined })"
        />
      </div>
      <template v-if="actionNode.retry">
        <label for="retry-count" class="lbl">重试次数</label>
        <UInput
          v-bind="numBind('retry-count', actionNode.retry.count, 1, 3)"
          @update:model-value="
            change(actionNode, {
              retry: { count: clampNumber($event, actionNode.retry!.count, 1, 3), seconds: actionNode.retry!.seconds }
            })
          "
        />
        <label for="retry-seconds" class="lbl">重试间隔（秒）</label>
        <UInput
          v-bind="numBind('retry-seconds', actionNode.retry.seconds, 1, 86400)"
          @update:model-value="
            change(actionNode, {
              retry: {
                count: actionNode.retry!.count,
                seconds: clampNumber($event, actionNode.retry!.seconds, 1, 86400)
              }
            })
          "
        />
      </template>
    </template>

    <div v-if="nodeOutputs.length" class="mt-3.5 pt-3 border-t border-[var(--line)] stack">
      <h3>输出字段</h3>
      <div class="grid gap-[5px]">
        <div
          v-for="field in nodeOutputs"
          :key="field.key"
          class="row-between px-2 py-[5px] rounded-md bg-[var(--ui-bg-muted)] border border-[var(--line)] text-xs"
        >
          <span>{{ field.label }}</span>
          <code class="font-mono text-[11px] text-[var(--dim)]">{{ field.key }}</code>
        </div>
      </div>
    </div>
  </div>
</template>
