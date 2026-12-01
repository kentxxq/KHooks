<script setup lang="ts">
import { nodeNames, type FlowNode, type Workflow } from '../../../shared/workflow'
import { nodeIcons, nodeTones } from '../node-icons'
import NodeConfig from './NodeConfig.vue'

defineProps<{
  draft: Workflow
  preview?: FlowNode
  node?: FlowNode
  selection: { nodes: string[]; edges: string[] }
  builtin: boolean
  busy: boolean
  locked: boolean
  canAdd: (type: FlowNode['type']) => boolean
}>()
const emit = defineEmits<{
  close: []
  add: [type: FlowNode['type']]
  changeNode: [node: FlowNode]
  removeSelection: []
}>()

const nodeUses: Partial<Record<FlowNode['type'], string>> = {
  manual: '点击「手动运行」时执行流程。',
  condition: '比较上游字段的值，根据结果走「是」或「否」分支。',
  delay: '等待设定的秒数，再执行下一个节点。',
  data: '设置一个 JSON 值，供下游节点引用。',
  notification: '在 Windows 上显示一条系统通知。'
}
</script>

<template>
  <aside class="inspector">
    <div class="panel-title">
      <UIcon name="i-lucide-sliders-horizontal" />
      <span>节点配置</span>
      <UButton
        class="ml-auto"
        color="neutral"
        variant="ghost"
        size="xs"
        icon="i-lucide-x"
        aria-label="关闭配置面板"
        @click="emit('close')"
      />
    </div>
    <div class="inspector-scroll">
      <div v-if="preview" class="inspector-content">
        <div class="section-row">
          <h2>
            <span class="node-icon" :data-tone="nodeTones[preview.type]"
              ><UIcon :name="nodeIcons[preview.type]" mode="svg" /></span
            >{{ nodeNames[preview.type] }}
          </h2>
          <span class="muted">预览</span>
          <UButton
            color="neutral"
            variant="ghost"
            size="xs"
            icon="i-lucide-plus"
            :aria-label="'添加' + nodeNames[preview.type]"
            :disabled="!canAdd(preview.type)"
            @click="emit('add', preview.type)"
            >添加</UButton
          >
        </div>
        <p v-if="nodeUses[preview.type]" class="node-use">{{ nodeUses[preview.type] }}</p>
        <NodeConfig :key="preview.type" :node="preview" :graph="draft" readonly />
      </div>
      <div v-else-if="node" class="inspector-content">
        <div class="section-row">
          <h2>
            <span class="node-icon" :data-tone="nodeTones[node.type]"
              ><UIcon :name="nodeIcons[node.type]" mode="svg" /></span
            >{{ node.type === 'call' && node.name ? node.name : nodeNames[node.type] }}
          </h2>
          <UButton
            v-if="!builtin"
            color="neutral"
            variant="ghost"
            icon="i-lucide-trash-2"
            aria-label="删除节点"
            :disabled="busy"
            @click="emit('removeSelection')"
          />
        </div>
        <div v-if="!builtin || node.name" class="fields node-name-field">
          <label for="node-name">节点名称</label>
          <span v-if="builtin" id="node-name">{{ node.name }}</span>
          <UInput
            v-else
            id="node-name"
            :model-value="node.name ?? ''"
            :maxlength="100"
            :disabled="busy"
            class="full-width"
            @update:model-value="emit('changeNode', { ...node, name: String($event) || undefined })"
          />
        </div>
        <NodeConfig
          :key="node.id"
          :node="node"
          :graph="draft"
          :readonly="locked"
          @change="emit('changeNode', $event)"
        />
      </div>
      <div v-else-if="selection.nodes.length > 1" class="inspector-content">
        <h2>已选中 {{ selection.nodes.length }} 个节点</h2>
      </div>
      <div v-else-if="selection.edges.length" class="inspector-content">
        <div class="section-row">
          <h2>{{ selection.edges.length === 1 ? '连线' : '已选中 ' + selection.edges.length + ' 条连线' }}</h2>
          <UButton
            v-if="!builtin"
            color="neutral"
            variant="ghost"
            icon="i-lucide-trash-2"
            aria-label="删除连线"
            :disabled="busy"
            @click="emit('removeSelection')"
          />
        </div>
      </div>
    </div>
  </aside>
</template>
