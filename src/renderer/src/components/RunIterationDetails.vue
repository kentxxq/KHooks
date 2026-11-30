<script setup lang="ts">
import type { RunStep } from '../../../shared/ipc'
import { nodeNames, type FlowNode } from '../../../shared/workflow'

defineProps<{ iterations: NonNullable<RunStep['iterations']> }>()
</script>

<template>
  <details class="info-box p-2">
    <summary class="cursor-pointer text-xs font-semibold">遍历结果（{{ iterations.length }} 项）</summary>
    <ol class="mt-2 space-y-2 pl-3 text-xs">
      <li v-for="({ index, step }, position) in iterations" :key="position">
        <strong>第 {{ index + 1 }} 项 · {{ nodeNames[step.type as FlowNode['type']] ?? step.type }}</strong>
        <span v-if="step.details?.status" class="muted"> · HTTP {{ step.details.status }}</span>
        <span v-if="(step.attempts ?? 0) > 1" class="muted"> · {{ step.attempts }} 次尝试</span>
        <p v-if="step.error" class="error-text">{{ step.error }}</p>
      </li>
    </ol>
  </details>
</template>
