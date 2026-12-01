<script setup lang="ts">
import { computed } from 'vue'
import { isEntry, nodeLabel, outputFields, parentsOf, type FlowNode, type Graph } from '../../../shared/workflow'
import { findWorkflow, useDesktop } from '../model'
import ActionNodeFields from './node-config/ActionNodeFields.vue'
import FlowNodeFields from './node-config/FlowNodeFields.vue'
import { clampNumber, type VariableField } from './node-config/helpers'
import LogicNodeFields from './node-config/LogicNodeFields.vue'

const props = defineProps<{
  node: FlowNode
  graph: Graph
  readonly: boolean
}>()
const emit = defineEmits<{ change: [node: FlowNode] }>()

const store = useDesktop()
const lookup = (id: string) => findWorkflow(id, store.data?.workflows)
const variableFields = computed<VariableField[]>((previous) => {
  const parents = parentsOf(props.graph, props.node.id)
  const fields = parents.flatMap((node, index) => {
    const next = parents[index - 1] ?? props.node
    const failure = props.graph.edges.some(
      (edge) => edge.from === node.id && edge.to === next.id && edge.port === 'error'
    )
    const items = failure
      ? [
          { key: 'error.message', label: '错误消息' },
          { key: 'error.attempts', label: '尝试次数' },
          ...(node.type === 'http' ? [{ key: 'error.status', label: 'HTTP 状态码' }] : [])
        ]
      : outputFields(node, lookup, props.graph)
    const label = nodeLabel(props.graph, node)
    return items.map((field) => ({
      id: node.id + '.' + field.key,
      label: (label + '-' + field.label).replace(/\s+/g, '')
    }))
  })
  // 复用内容相同的候选项，避免编辑时重建变量标签和菜单结果。
  if (
    previous?.length === fields.length &&
    fields.every((field, index) => field.id === previous[index].id && field.label === previous[index].label)
  )
    return previous
  return fields
})
const nodeOutputs = computed(() => outputFields(props.node, lookup, props.graph))

type Action = Extract<FlowNode, { retry?: unknown }>
// 条件节点只有「是/否」出口且运行期不会失败,不提供重试配置(该 computed 仅服务「失败后重试」区块)。
const actionNode = computed(() =>
  isEntry(props.node) || props.node.type === 'condition' || props.node.type === 'output'
    ? undefined
    : (props.node as Action)
)

function change<N extends FlowNode>(node: N, patch: Partial<N>): void {
  emit('change', { ...node, ...patch })
}
</script>

<template>
  <div class="fields">
    <FlowNodeFields
      :node="node"
      :graph="graph"
      :fields="variableFields"
      :readonly="readonly"
      @change="emit('change', $event)"
    />
    <LogicNodeFields :node="node" :fields="variableFields" :readonly="readonly" @change="emit('change', $event)" />
    <ActionNodeFields :node="node" :fields="variableFields" :readonly="readonly" @change="emit('change', $event)" />
    <template v-if="actionNode">
      <div class="section-row field-group">
        <label for="retry-toggle">失败后重试</label>
        <USwitch
          id="retry-toggle"
          :model-value="Boolean(actionNode.retry)"
          :disabled="readonly"
          @update:model-value="change(actionNode, { retry: $event ? { count: 1, seconds: 1 } : undefined })"
        />
      </div>
      <template v-if="actionNode.retry">
        <label for="retry-count">重试次数</label>
        <UInput
          id="retry-count"
          type="number"
          :min="1"
          :max="3"
          :model-value="actionNode.retry.count"
          :disabled="readonly"
          @update:model-value="
            change(actionNode, {
              retry: { count: clampNumber($event, actionNode.retry!.count, 1, 3), seconds: actionNode.retry!.seconds }
            })
          "
        />
        <label for="retry-seconds">重试间隔（秒）</label>
        <UInput
          id="retry-seconds"
          type="number"
          :min="1"
          :max="86400"
          :model-value="actionNode.retry.seconds"
          :disabled="readonly"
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
    <div v-if="nodeOutputs.length" class="node-outputs">
      <h3>输出字段</h3>
      <div class="node-output-list">
        <div v-for="field in nodeOutputs" :key="field.key" class="node-output-item">
          <span>{{ field.label }}</span>
          <code>{{ field.key }}</code>
        </div>
      </div>
    </div>
  </div>
</template>
