<script setup lang="ts">
import type { RunCall, RunStep } from '../../../shared/ipc'
import { nodeLabel, nodeNames, type FlowNode } from '../../../shared/workflow'

defineProps<{ calls?: RunCall[]; iterations?: NonNullable<RunStep['iterations']> }>()
const boxCls = 'p-2 rounded-[9px] bg-[var(--ui-bg-muted)] border border-[var(--line)]'
const label = (call: RunCall, nodeId: string) => {
  const node = call.workflow.nodes.find(({ id }) => id === nodeId)
  return node ? nodeLabel(call.workflow, node) : nodeId
}
</script>

<template>
  <div v-if="calls?.length" class="grid gap-2">
    <details v-for="(call, index) in calls" :key="index" :class="boxCls">
      <summary class="cursor-pointer text-xs font-semibold">
        {{ call.workflow.name }}<template v-if="call.entryNodeId"> · {{ label(call, call.entryNodeId) }}</template
        ><template v-if="call.item !== undefined"> · 第 {{ call.item + 1 }} 项</template>
      </summary>
      <ol class="mt-2 space-y-2 pl-3 text-xs">
        <li v-for="step in call.steps" :key="step.nodeId">
          <strong>{{ label(call, step.nodeId) }}</strong>
          <span v-if="step.details?.status" class="text-[var(--dim)]"> · HTTP {{ step.details.status }}</span>
          <p v-if="step.error" class="text-[var(--danger)]">{{ step.error }}</p>
          <pre
            v-if="step.type === 'output' && step.output !== undefined"
            class="mt-1 p-2 rounded-md bg-[var(--surface)] border border-[var(--line)] font-mono text-[11px] overflow-auto max-h-60 whitespace-pre-wrap break-words"
            >{{ JSON.stringify(step.output, null, 2) }}</pre>
          <RunCallDetails
            v-if="step.calls?.length || step.iterations?.length"
            :calls="step.calls"
            :iterations="step.iterations"
          />
        </li>
      </ol>
    </details>
  </div>
  <details v-if="iterations?.length" :class="boxCls">
    <summary class="cursor-pointer text-xs font-semibold">遍历结果（{{ iterations.length }} 项）</summary>
    <ol class="mt-2 space-y-2 pl-3 text-xs">
      <li v-for="({ index, step }, position) in iterations" :key="position">
        <strong>第 {{ index + 1 }} 项 · {{ nodeNames[step.type as FlowNode['type']] ?? step.type }}</strong>
        <span v-if="step.details?.status" class="text-[var(--dim)]"> · HTTP {{ step.details.status }}</span>
        <span v-if="(step.attempts ?? 0) > 1" class="text-[var(--dim)]"> · {{ step.attempts }} 次尝试</span>
        <p v-if="step.error" class="text-[var(--danger)]">{{ step.error }}</p>
      </li>
    </ol>
  </details>
</template>
