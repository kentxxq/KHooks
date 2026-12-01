<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRoute } from 'vue-router'
import type { RunSource } from '../../../shared/ipc'
import { nodeLabel } from '../../../shared/workflow'
import FlowCanvas from '../components/FlowCanvas.vue'
import RunResultPanel from '../components/RunResultPanel.vue'
import { dateTime, runLabels, useDesktop } from '../model'

const route = useRoute()
const store = useDesktop()

const sources: Record<RunSource, string> = { automatic: '自动触发', manual: '手动运行', preview: '草稿试跑' }
const run = computed(() => store.data?.runs.find((value) => value.id === route.params.id))

const entryLabel = computed(() => {
  if (!run.value) return
  const { workflow, entryNodeId, steps } = run.value
  const node = workflow.nodes.find(({ id }) => id === (entryNodeId ?? steps[0]?.nodeId))
  return node && nodeLabel(workflow, node)
})

const selected = ref('')
const selection = computed({
  get: () => ({ nodes: selected.value ? [selected.value] : [], edges: [] as string[] }),
  set: (value: { nodes: string[]; edges: string[] }) => {
    selected.value = value.nodes.at(-1) ?? ''
  }
})
</script>

<template>
  <main v-if="run" class="editor run-detail">
    <div class="editor-stage">
      <section class="canvas-panel">
        <div class="canvas-island canvas-island-left">
          <RouterLink
            :to="{ name: 'runs', query: { flow: run.workflowId } }"
            class="back-link"
            aria-label="返回运行记录"
          >
            <UIcon name="i-lucide-arrow-left" />
          </RouterLink>
          <div class="run-meta">
            <strong>{{ run.name }}</strong>
            <small class="muted">
              {{ dateTime(run.startedAt) }}
              <template v-if="run.source"> · {{ sources[run.source] }}</template>
              <template v-if="entryLabel"> · {{ entryLabel }}</template>
            </small>
          </div>
          <span class="status" :class="{ online: run.status === 'success', danger: run.status === 'failed' }">
            {{ runLabels[run.status] }}
          </span>
        </div>

        <FlowCanvas :key="run.id" v-model:selection="selection" :graph="run.workflow" :run="run" readonly />
      </section>

      <RunResultPanel v-model:selected="selected" class="run-inspector" :run="run" />
    </div>
  </main>
  <main v-else class="page">
    <h1>运行记录不存在</h1>
    <RouterLink to="/runs" class="text-link">返回运行记录</RouterLink>
  </main>
</template>
