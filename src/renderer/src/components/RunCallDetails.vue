<script setup lang="ts">
import type { RunCall } from '../../../shared/ipc'
import { nodeLabel } from '../../../shared/workflow'
import RunIterationDetails from './RunIterationDetails.vue'

defineProps<{ calls: RunCall[] }>()

function label(call: RunCall, nodeId: string): string {
  const node = call.workflow.nodes.find(({ id }) => id === nodeId)
  return node ? nodeLabel(call.workflow, node) : nodeId
}
</script>

<template>
  <div class="fields">
    <details v-for="(call, index) in calls" :key="index" class="info-box p-2">
      <summary class="cursor-pointer text-xs font-semibold">
        {{ call.workflow.name }}<template v-if="call.entryNodeId"> · {{ label(call, call.entryNodeId) }}</template
        ><template v-if="call.item !== undefined"> · 第 {{ call.item + 1 }} 项</template>
      </summary>
      <ol class="mt-2 space-y-2 pl-3 text-xs">
        <li v-for="step in call.steps" :key="step.nodeId">
          <strong>{{ label(call, step.nodeId) }}</strong>
          <span v-if="step.details?.status" class="muted"> · HTTP {{ step.details.status }}</span>
          <p v-if="step.error" class="error-text">{{ step.error }}</p>
          <pre v-if="step.type === 'output' && step.output !== undefined" class="kv-code">{{
            JSON.stringify(step.output, null, 2)
          }}</pre>
          <RunCallDetails v-if="step.calls?.length" :calls="step.calls" />
          <RunIterationDetails v-if="step.iterations?.length" :iterations="step.iterations" />
        </li>
      </ol>
    </details>
  </div>
</template>
