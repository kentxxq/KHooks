<script setup lang="ts">
import { computed } from 'vue'
import { Handle, Position } from '@xyflow/vue'
import { isEntry, isTrigger, nodeNames, type FlowNode } from '../../../shared/workflow'
import { nodeIcons, nodeTones } from '../node-icons'

const props = defineProps<{
  data: { node: FlowNode; start: boolean; inLoop?: boolean; active: boolean; failed: boolean }
  selected?: boolean
}>()
const name = computed(() => props.data.node.name?.trim())
const subtitle = computed(() =>
  props.data.node.type === 'interval'
    ? (props.data.node.clock?.time ?? `每 ${props.data.node.seconds} 秒`)
    : props.data.node.type === 'http'
      ? props.data.node.method
      : ''
)
const ports = computed(() =>
  props.data.node.type === 'condition'
    ? [
        { id: 'yes', label: '是' },
        { id: 'no', label: '否' }
      ]
    : [
        { id: 'next', label: '成功' },
        { id: 'error', label: '失败' }
      ]
)
</script>

<template>
  <div
    class="flow-card relative w-[220px] min-h-[76px] p-0 rounded-[14px] border border-[var(--ui-border-accented)] bg-[var(--surface)] shadow-[0_3px_12px_rgb(0_0_0/6%)] hover:shadow-[0_6px_18px_rgb(0_0_0/10%)] overflow-visible transition-[border-color,box-shadow] duration-150"
    :class="[data.node.type, { selected, executed: data.active, failed: data.failed, trigger: isTrigger(data.node) }]"
    :data-testid="'node-' + data.node.type"
  >
    <Handle v-if="!isEntry(data.node)" id="in" type="target" :position="Position.Left" />
    <div class="flex items-center gap-[9px] px-3 py-2.5 font-[650] whitespace-nowrap">
      <span class="node-icon" :data-tone="nodeTones[data.node.type]"
        ><UIcon :name="nodeIcons[data.node.type]" mode="svg"
      /></span>
      <span class="grid min-w-0">
        <span class="truncate" :title="name">{{ name || nodeNames[data.node.type] }}</span>
        <small
          v-if="data.start"
          class="flex items-center gap-[3px] text-[var(--accent)] text-[11px] font-semibold leading-[1.2]"
          ><UIcon name="i-lucide-play" /> 起点</small
        >
        <small v-else class="dim text-[11px] font-normal leading-[1.2]">{{
          name ? nodeNames[data.node.type] : isTrigger(data.node) ? '触发器' : '执行节点'
        }}</small>
      </span>
      <UIcon
        v-if="data.active"
        class="flex-none ml-auto"
        :class="data.failed ? 'text-[var(--danger)]' : 'text-[var(--success)]'"
        :name="data.failed ? 'i-lucide-circle-x' : 'i-lucide-circle-check'"
      />
    </div>
    <div
      v-if="subtitle || data.inLoop"
      class="mx-3 mb-2.5 px-2 py-1 rounded-md text-[11px]"
      :class="
        data.inLoop
          ? 'inline-flex items-center gap-1 text-[light-dark(var(--color-violet-700),var(--color-violet-300))] bg-[light-dark(var(--color-violet-50),var(--color-violet-950))]'
          : 'bg-[var(--ui-bg-muted)] dim'
      "
    >
      <template v-if="data.inLoop">逐项并行<template v-if="subtitle"> · {{ subtitle }}</template></template>
      <template v-else>{{ subtitle }}</template>
    </div>
    <Handle v-if="isEntry(data.node)" id="next" type="source" :position="Position.Right" />
    <div
      v-else-if="data.node.type !== 'output'"
      class="border-t border-[var(--line)] px-3 py-1.5 grid gap-1 text-[11px] dim text-right"
    >
      <span v-for="p in ports" :key="p.id" class="branch-port relative flex items-center justify-end gap-1">
        <span>{{ p.label }}</span><Handle :id="p.id" type="source" :position="Position.Right" />
      </span>
    </div>
  </div>
</template>
