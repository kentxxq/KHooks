<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useToast } from '@nuxt/ui/composables/useToast'
import { conversions, type FlowNode, type Rule } from '../../../../shared/workflow'
import VariableInput from '../VariableInput.vue'
import type { VariableField } from './helpers'

const props = defineProps<{
  node: FlowNode
  fields: VariableField[]
  readonly: boolean
}>()
const emit = defineEmits<{ change: [node: FlowNode] }>()

const toast = useToast()
const conditionRules = computed<Rule[]>(() =>
  props.node.type === 'condition' ? (props.node.group?.rules ?? [asRule(props.node)]) : []
)
const extractModeVariable = ref(false)
watch(
  () => (props.node.type === 'extract' ? props.node.mode : ''),
  (mode) => {
    if (mode !== 'text' && mode !== 'json') extractModeVariable.value = true
  },
  { immediate: true }
)
const extractModeOptions = [
  { value: 'text', label: '文本 / 正则' },
  { value: 'json', label: 'JSON (JSONPath)' }
]
const extractCheckOptions = [
  { label: '无', value: 'none' },
  { label: 'IPv4', value: 'ipv4' }
]
const extractSelectorLabel = computed(() => {
  if (props.node.type !== 'extract') return ''
  if (extractModeVariable.value) return 'JSONPath 或正则捕获组'
  return props.node.mode === 'json' ? 'JSONPath' : '正则捕获组'
})
const comparisons = [
  { value: 'eq', label: '等于' },
  { value: 'ne', label: '不等于' },
  { value: 'gt', label: '大于' },
  { value: 'gte', label: '大于等于' },
  { value: 'lt', label: '小于' },
  { value: 'lte', label: '小于等于' },
  { value: 'exists', label: '存在' },
  { value: 'contains', label: '包含' },
  { value: 'startsWith', label: '开头是' },
  { value: 'endsWith', label: '结尾是' }
]
const dataModeOptions = [
  { value: 'mapping', label: '字段映射' },
  { value: 'json', label: 'JSON' }
]
const conversionOptions = Object.entries(conversions).map(([value, label]) => ({ value, label }))
const matchModeOptions = [
  { value: 'all', label: '全部满足' },
  { value: 'any', label: '任一满足' }
]

function change<N extends FlowNode>(node: N, patch: Partial<N>): void {
  emit('change', { ...node, ...patch })
}

function asRule({ field, operator, value }: Rule): Rule {
  return { field, operator, value }
}

function updateRule(index: number, patch: Partial<Rule>): void {
  if (props.node.type !== 'condition') return
  if (!props.node.group) change(props.node, patch)
  else
    change(props.node, {
      group: {
        ...props.node.group,
        rules: props.node.group.rules.map((rule, i) => (i === index ? { ...rule, ...patch } : rule))
      }
    })
}

function setRules(
  rules: Rule[],
  match = props.node.type === 'condition' ? (props.node.group?.match ?? 'all') : 'all'
): void {
  if (props.node.type !== 'condition') return
  if (rules.length === 1 && !props.node.group) change(props.node, rules[0])
  else change(props.node, { group: { match, rules } })
}

function setDataMode(mode: 'json' | 'mapping'): void {
  const node = props.node
  if (node.type !== 'data') return
  if (mode === 'mapping') {
    if (node.mapping) return
    let mapping: NonNullable<Extract<FlowNode, { type: 'data' }>['mapping']> = [{ key: '', value: '', convert: 'keep' }]
    try {
      const parsed: unknown = JSON.parse(node.value)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const entries = Object.entries(parsed)
        if (entries.length) {
          mapping = entries.map(([key, item]) => ({
            key,
            value: typeof item === 'string' ? item : JSON.stringify(item),
            convert:
              typeof item === 'number'
                ? 'number'
                : typeof item === 'boolean'
                  ? 'boolean'
                  : typeof item === 'string'
                    ? 'keep'
                    : 'text'
          }))
        }
      }
    } catch {
      /* 非法 JSON 时保持默认空行 */
    }
    change(node, { mapping })
    return
  }
  if (!node.mapping) return
  let value = node.value
  const trimmed = value.trim()
  if ((!trimmed || trimmed === '{}' || trimmed === 'null') && node.mapping.some((field) => field.key.trim())) {
    const object = Object.fromEntries(
      node.mapping.filter((field) => field.key.trim()).map((field) => [field.key.trim(), field.value])
    )
    value = JSON.stringify(object, null, 2)
  }
  change(node, { mapping: undefined, value })
}

function formatDataJson(): void {
  const node = props.node
  if (node.type !== 'data' || node.mapping) return
  try {
    change(node, { value: JSON.stringify(JSON.parse(node.value), null, 2) })
  } catch {
    toast.add({ title: 'JSON 格式无效，无法格式化', color: 'error' })
  }
}

function toggleExtractModeVariable(): void {
  const node = props.node
  if (node.type !== 'extract') return
  if (extractModeVariable.value) {
    extractModeVariable.value = false
    if (node.mode !== 'text' && node.mode !== 'json') change(node, { mode: 'text' })
  } else {
    extractModeVariable.value = true
  }
}

function updateMapping(
  index: number,
  patch: Partial<NonNullable<Extract<FlowNode, { type: 'data' }>['mapping']>[number]>
): void {
  if (props.node.type === 'data' && props.node.mapping) {
    change(props.node, {
      mapping: props.node.mapping.map((field, i) => (i === index ? { ...field, ...patch } : field))
    })
  }
}
</script>

<template>
  <template v-if="node.type === 'extract' || node.type === 'valueChange'">
    <label for="source-value">输入值</label>
    <VariableInput
      id="source-value"
      label="输入值"
      :model-value="node.value"
      :fields="fields"
      :readonly="readonly"
      @update:model-value="change(node, { value: $event })"
    />
  </template>
  <template v-if="node.type === 'extract'">
    <div class="section-row">
      <label for="extract-mode">提取模式</label>
      <UButton v-if="!readonly" size="xs" color="neutral" variant="ghost" @click="toggleExtractModeVariable">
        {{ extractModeVariable ? '固定选项' : '引用变量' }}
      </UButton>
    </div>
    <VariableInput
      v-if="extractModeVariable"
      id="extract-mode"
      label="提取模式"
      :model-value="node.mode"
      :fields="fields"
      :readonly="readonly"
      @update:model-value="change(node, { mode: $event })"
    />
    <USelect
      v-else
      id="extract-mode"
      class="full-width"
      :items="extractModeOptions"
      :model-value="node.mode === 'json' ? 'json' : 'text'"
      :disabled="readonly"
      @update:model-value="change(node, { mode: String($event) })"
    />
    <label for="extract-selector">{{ extractSelectorLabel }}</label>
    <VariableInput
      id="extract-selector"
      :label="extractSelectorLabel"
      :model-value="node.selector"
      :fields="fields"
      :readonly="readonly"
      @update:model-value="change(node, { selector: $event })"
    />
    <label for="extract-check">校验</label>
    <USelect
      id="extract-check"
      class="full-width"
      :items="extractCheckOptions"
      :model-value="node.check"
      :disabled="readonly"
      @update:model-value="change(node, { check: $event as 'none' | 'ipv4' })"
    />
  </template>
  <template v-if="node.type === 'data'">
    <label for="data-mode">数据模式</label>
    <USelect
      id="data-mode"
      class="full-width"
      :model-value="node.mapping ? 'mapping' : 'json'"
      :items="dataModeOptions"
      :disabled="readonly"
      @update:model-value="setDataMode($event as 'json' | 'mapping')"
    />
    <template v-if="node.mapping">
      <div v-for="(field, index) in node.mapping" :key="index">
        <UInput
          :aria-label="'字段名称 ' + (index + 1)"
          :model-value="field.key"
          :maxlength="200"
          :disabled="readonly"
          @update:model-value="updateMapping(index, { key: String($event) })"
        />
        <VariableInput
          :id="'mapping-value-' + index"
          :label="'字段值 ' + (index + 1)"
          :fields="fields"
          :model-value="field.value"
          :maxlength="32000"
          :readonly="readonly"
          @update:model-value="updateMapping(index, { value: $event })"
        />
        <USelect
          class="full-width"
          :aria-label="'字段类型 ' + (index + 1)"
          :model-value="field.convert"
          :items="conversionOptions"
          :disabled="readonly"
          @update:model-value="updateMapping(index, { convert: $event as keyof typeof conversions })"
        />
        <UButton
          v-if="!readonly"
          variant="ghost"
          size="xs"
          color="neutral"
          @click="change(node, { mapping: node.mapping?.filter((_, i) => i !== index) })"
          >删除字段</UButton
        >
      </div>
      <UButton
        v-if="!readonly"
        variant="outline"
        size="xs"
        color="neutral"
        :disabled="node.mapping.length >= 50"
        @click="change(node, { mapping: [...(node.mapping ?? []), { key: '', value: '', convert: 'keep' }] })"
        >添加字段</UButton
      >
    </template>
    <template v-else>
      <VariableInput
        id="data-value"
        label="JSON 值"
        :fields="fields"
        :model-value="node.value"
        :rows="6"
        :maxlength="32000"
        class="code-input"
        :readonly="readonly"
        expandable
        @update:model-value="change(node, { value: $event })"
      />
      <div v-if="!readonly" class="actions">
        <UButton size="xs" color="neutral" variant="outline" @click="formatDataJson">格式化 JSON</UButton>
      </div>
    </template>
  </template>
  <template v-if="node.type === 'condition'">
    <template v-if="node.group">
      <label for="condition-match">匹配方式</label>
      <USelect
        id="condition-match"
        class="full-width"
        :model-value="node.group.match"
        :items="matchModeOptions"
        :disabled="readonly"
        @update:model-value="setRules(conditionRules, $event as 'all' | 'any')"
      />
    </template>
    <div v-for="(rule, index) in conditionRules" :key="index">
      <label :for="'condition-field-' + index">上游字段</label>
      <VariableInput
        :id="'condition-field-' + index"
        label="上游字段"
        :model-value="rule.field"
        :maxlength="300"
        :fields="fields"
        :readonly="readonly"
        field-path
        @update:model-value="updateRule(index, { field: $event })"
      />
      <label :for="'operator-' + index">运算符</label>
      <USelect
        :id="'operator-' + index"
        class="full-width"
        :model-value="rule.operator"
        :items="comparisons"
        :disabled="readonly"
        @update:model-value="updateRule(index, { operator: $event as Rule['operator'] })"
      />
      <template v-if="rule.operator !== 'exists'">
        <label :for="'compare-value-' + index">比较值</label>
        <UInput
          :id="'compare-value-' + index"
          :model-value="rule.value"
          :maxlength="2000"
          class="full-width"
          :disabled="readonly"
          @update:model-value="updateRule(index, { value: String($event) })"
        />
      </template>
      <UButton
        v-if="!readonly && conditionRules.length > 1"
        variant="ghost"
        size="xs"
        color="neutral"
        @click="setRules(conditionRules.filter((_, i) => i !== index))"
        >删除条件</UButton
      >
    </div>
    <UButton
      v-if="!readonly"
      variant="outline"
      size="xs"
      color="neutral"
      :disabled="conditionRules.length >= 20"
      @click="setRules([...conditionRules, { field: '', operator: 'eq', value: '' }])"
      >添加条件</UButton
    >
  </template>
</template>
