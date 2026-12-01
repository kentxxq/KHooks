<script setup lang="ts">
import { computed } from 'vue'
import { useToast } from '@nuxt/ui/composables/useToast'
import {
  analyzeParallelScopes,
  inferArrayItemKeys,
  inputOf,
  parameterTypes,
  systemEvents,
  validateWorkflow,
  type FlowNode,
  type Graph
} from '../../../../shared/workflow'
import { allWorkflows, entryOptions, findWorkflow, useDesktop } from '../../model'
import VariableInput from '../VariableInput.vue'
import { clampNumber, toggleListItem, type VariableField } from './helpers'

const props = defineProps<{
  node: FlowNode
  graph: Graph
  fields: VariableField[]
  readonly: boolean
}>()
const emit = defineEmits<{ change: [node: FlowNode] }>()

const toast = useToast()
const store = useDesktop()
const lookup = (id: string) => findWorkflow(id, store.data?.workflows)
const callTarget = computed(() => (props.node.type === 'call' ? lookup(props.node.workflowId) : undefined))
const callEntries = computed(() => (callTarget.value ? entryOptions(callTarget.value) : []))
const callEntryId = computed(() => (props.node.type === 'call' ? props.node.entryNodeId : undefined))
const workflowOptions = computed(() => {
  const candidates = allWorkflows(store.data?.workflows)
  if (callTarget.value && !candidates.some(({ id }) => id === callTarget.value?.id)) candidates.push(callTarget.value)
  return candidates.flatMap((flow) => {
    if (validateWorkflow(flow) || ('id' in props.graph && flow.id === props.graph.id)) return []
    return [{ label: flow.name, value: flow.id }]
  })
})
const typeOptions = parameterTypes.map((value) => ({
  value,
  label: { string: '文本', number: '数字', boolean: '布尔', object: '对象', array: '数组', json: '任意 JSON' }[value]
}))
const inParallelCollector = computed(() => analyzeParallelScopes(props.graph).collectorOf.has(props.node.id))
const voteFieldSuggestions = computed(() =>
  props.node.type === 'vote' && !inParallelCollector.value
    ? inferArrayItemKeys(props.graph, props.node.id, props.node.items)
    : []
)
const clockMode = computed(() =>
  props.node.type === 'interval' && props.node.clock ? (props.node.clock.days ? 'weekly' : 'daily') : 'interval'
)
const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const scheduleModeOptions = [
  { value: 'interval', label: '固定间隔' },
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' }
]

function change<N extends FlowNode>(node: N, patch: Partial<N>): void {
  emit('change', { ...node, ...patch })
}

function setClock(mode: string): void {
  if (props.node.type !== 'interval') return
  change(props.node, {
    clock:
      mode === 'interval'
        ? undefined
        : {
            time: props.node.clock?.time ?? '09:00',
            days: mode === 'weekly' ? (props.node.clock?.days ?? [1]) : undefined
          }
  })
}

function selectDay(day: number, checked: boolean): void {
  if (props.node.type !== 'interval' || !props.node.clock?.days) return
  const days = toggleListItem(props.node.clock.days, day, checked)
  if (days.length) change(props.node, { clock: { ...props.node.clock, days: days.sort() } })
}

function selectSystemEvent(event: keyof typeof systemEvents, checked: boolean): void {
  if (props.node.type !== 'system') return
  change(props.node, { events: toggleListItem(props.node.events, event, checked) })
}

function selectWorkflow(id: string): void {
  const node = props.node
  if (node.type !== 'call') return
  const target = lookup(id)
  if (!target || id === node.workflowId) return
  const fields = inputOf(target)?.fields ?? []
  change(node, {
    workflowId: id,
    entryNodeId: undefined,
    args: Object.fromEntries(fields.map(({ key }) => [key, node.args[key] ?? 'null']))
  })
}

function selectCallEntry(entryNodeId?: string): void {
  if (props.node.type === 'call') change(props.node, { entryNodeId })
}

function setInputField(index: number, patch: Partial<Extract<FlowNode, { type: 'input' }>['fields'][number]>): void {
  if (props.node.type !== 'input') return
  change(props.node, { fields: props.node.fields.map((field, i) => (i === index ? { ...field, ...patch } : field)) })
}

function setOutputKey(key: string, next: string): void {
  const node = props.node
  if (node.type !== 'output' || key === next) return
  if (next && (!/^[\w-]{1,80}$/.test(next) || Object.hasOwn(node.fields, next))) {
    toast.add({ title: '输出字段名称无效或已存在', color: 'error' })
    return
  }
  const entries = Object.entries(node.fields).filter(([name]) => name !== key)
  if (next) entries.push([next, node.fields[key] ?? 'null'])
  change(node, { fields: Object.fromEntries(entries) })
}

function newOutputKey(fields: Record<string, string>): string {
  let index = Object.keys(fields).length + 1
  while (Object.hasOwn(fields, `field${index}`)) index++
  return `field${index}`
}
</script>

<template>
  <template v-if="node.type === 'input'">
    <div v-for="(field, index) in node.fields" :key="index">
      <UInput
        :aria-label="'输入字段 ' + (index + 1)"
        :model-value="field.key"
        :disabled="readonly"
        @update:model-value="setInputField(index, { key: String($event) })"
      />
      <USelect
        :aria-label="'输入类型 ' + (index + 1)"
        :items="typeOptions"
        :model-value="field.type"
        :disabled="readonly"
        @update:model-value="setInputField(index, { type: $event })"
      />
      <UButton
        v-if="!readonly"
        variant="ghost"
        size="xs"
        @click="change(node, { fields: node.fields.filter((_, i) => i !== index) })"
        >删除字段</UButton
      >
    </div>
    <UButton
      v-if="!readonly"
      variant="outline"
      size="xs"
      :disabled="node.fields.length >= 50"
      @click="
        change(node, {
          fields: [
            ...node.fields,
            { key: newOutputKey(Object.fromEntries(node.fields.map(({ key }) => [key, '']))), type: 'json' }
          ]
        })
      "
      >添加输入</UButton
    >
  </template>
  <template v-if="node.type === 'output'">
    <div v-for="(expression, key, index) in node.fields" :key="key">
      <UInput
        :aria-label="'输出字段 ' + (index + 1)"
        :model-value="key"
        :disabled="readonly"
        @change="setOutputKey(key, ($event.target as HTMLInputElement).value.trim() || key)"
      />
      <VariableInput
        :id="'output-' + index"
        :label="'输出值 ' + key"
        :model-value="expression"
        :fields="fields"
        :readonly="readonly"
        @update:model-value="change(node, { fields: { ...node.fields, [key]: $event } })"
      />
      <UButton v-if="!readonly" variant="ghost" size="xs" @click="setOutputKey(key, '')">删除字段</UButton>
    </div>
    <UButton
      v-if="!readonly"
      variant="outline"
      size="xs"
      :disabled="Object.keys(node.fields).length >= 50"
      @click="setOutputKey('', newOutputKey(node.fields))"
      >添加输出</UButton
    >
  </template>
  <div v-if="callEntries.length > 1 || callEntryId" class="fields">
    <label for="call-entry">调用入口</label>
    <USelect
      id="call-entry"
      class="full-width"
      :items="callEntries"
      :model-value="callEntryId"
      :disabled="readonly"
      @update:model-value="selectCallEntry($event)"
    />
    <UButton
      v-if="callEntryId && callEntries.length === 1 && !readonly"
      variant="ghost"
      size="xs"
      @click="selectCallEntry()"
      >使用唯一入口</UButton
    >
  </div>
  <template v-if="node.type === 'call'">
    <template v-if="!callTarget">
      <label for="call-workflow">子工作流</label>
      <USelect
        id="call-workflow"
        class="full-width"
        :items="workflowOptions"
        :model-value="node.workflowId || undefined"
        :disabled="readonly"
        @update:model-value="selectWorkflow(String($event))"
      />
    </template>
    <RouterLink v-if="callTarget" :to="{ name: 'editor', params: { id: callTarget.id } }" class="text-link"
      >查看子工作流</RouterLink
    >
    <div v-for="field in callTarget ? inputOf(callTarget)?.fields : []" :key="field.key" class="fields">
      <label :for="'call-' + field.key"
        >{{ field.key }}（{{ typeOptions.find(({ value }) => value === field.type)?.label }}）</label
      >
      <VariableInput
        :id="'call-' + field.key"
        :label="field.key"
        :model-value="node.args[field.key] ?? 'null'"
        :fields="fields"
        :readonly="readonly"
        @update:model-value="change(node, { args: { ...node.args, [field.key]: $event } })"
      />
    </div>
  </template>
  <template v-if="node.type === 'parallel'">
    <label for="array-items">输入数组</label>
    <VariableInput
      id="array-items"
      label="输入数组"
      :model-value="node.items"
      :fields="fields"
      :readonly="readonly"
      @update:model-value="change(node, { items: $event })"
    />
  </template>
  <template v-if="node.type === 'collect'">
    <label for="collect-value">汇总值</label>
    <VariableInput
      id="collect-value"
      label="汇总值"
      :model-value="node.value"
      :fields="fields"
      :readonly="readonly"
      @update:model-value="change(node, { value: $event })"
    />
  </template>
  <template v-if="node.type === 'vote'">
    <template v-if="inParallelCollector">
      <label for="vote-value">计票值</label>
      <VariableInput
        id="vote-value"
        label="计票值"
        :model-value="node.value ?? ''"
        :fields="fields"
        :readonly="readonly"
        @update:model-value="change(node, { value: $event })"
      />
    </template>
    <template v-else>
      <label for="array-items">输入数组</label>
      <VariableInput
        id="array-items"
        label="输入数组"
        :model-value="node.items"
        :fields="fields"
        :readonly="readonly"
        @update:model-value="change(node, { items: $event })"
      />
      <label for="vote-field">计票字段</label>
      <UInput
        id="vote-field"
        :model-value="node.field"
        :disabled="readonly"
        @update:model-value="change(node, { field: String($event) })"
      />
      <div v-if="!readonly && voteFieldSuggestions.length" class="field-chips">
        <UButton
          v-for="key in voteFieldSuggestions"
          :key="key"
          size="xs"
          :color="node.field === key ? 'primary' : 'neutral'"
          :variant="node.field === key ? 'soft' : 'outline'"
          @click="change(node, { field: key })"
        >
          {{ key }}
        </UButton>
      </div>
    </template>
  </template>
  <template v-if="node.type === 'interval'">
    <label for="schedule-mode">定时模式</label>
    <USelect
      id="schedule-mode"
      class="full-width"
      :model-value="clockMode"
      :items="scheduleModeOptions"
      :disabled="readonly"
      @update:model-value="setClock(String($event))"
    />
    <template v-if="node.clock">
      <label for="clock-time">执行时间</label>
      <UInput
        id="clock-time"
        type="time"
        :model-value="node.clock.time"
        :disabled="readonly"
        @update:model-value="change(node, { clock: { ...node.clock, time: String($event) || node.clock.time } })"
      />
      <div v-if="node.clock.days" class="field-group check-list">
        <UCheckbox
          v-for="(day, index) in weekdays"
          :key="day"
          :label="day"
          :model-value="node.clock.days.includes(index)"
          :disabled="readonly || (node.clock.days.length === 1 && node.clock.days.includes(index))"
          @update:model-value="selectDay(index, Boolean($event))"
        />
      </div>
    </template>
  </template>
  <template v-if="node.type === 'interval' && !node.clock">
    <label for="interval">运行间隔（秒）</label>
    <UInput
      id="interval"
      type="number"
      :min="1"
      :max="86400"
      :model-value="node.seconds"
      :disabled="readonly"
      class="full-width"
      @update:model-value="change(node, { seconds: clampNumber($event, node.seconds, 1, 86400) })"
    />
  </template>
  <template v-if="node.type === 'system'">
    <div class="check-list">
      <UCheckbox
        v-for="(label, event) in systemEvents"
        :key="event"
        :label="label"
        :model-value="node.events.includes(event)"
        :disabled="readonly"
        @update:model-value="selectSystemEvent(event, Boolean($event))"
      />
    </div>
  </template>
</template>
