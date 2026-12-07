<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRoute } from 'vue-router'
import { nodeLabel } from '../../../shared/workflow'
import FlowCanvas from '../components/FlowCanvas.vue'
import RunResultPanel from '../components/RunResultPanel.vue'
import { dateTime, runLabels, sourceLabels, useDesktop } from '../model'

const route = useRoute()
const store = useDesktop()
const run = computed(() => store.data?.runs.find((value) => value.id === route.params.id))
const entryLabel = computed(() => {
  if (!run.value) return
  const node = run.value.workflow.nodes.find(({ id }) => id === (run.value!.entryNodeId ?? run.value!.steps[0]?.nodeId))
  return node && nodeLabel(run.value.workflow, node)
})
const selected = ref('')
const selection = computed({
  get: () => ({ nodes: selected.value ? [selected.value] : [], edges: [] as string[] }),
  set: (v: { nodes: string[]; edges: string[] }) => (selected.value = v.nodes.at(-1) ?? '')
})
</script>

<template>
  <main v-if="run" class="editor run-detail h-full flex flex-col min-h-0">
    <div class="relative flex-1 min-h-0 overflow-hidden">
      <section class="absolute inset-0 flex flex-col bg-[var(--ui-bg-muted)]">
        <div class="canvas-island left-3 max-w-[calc(50%-20px)]">
          <RouterLink :to="{ name: 'runs', query: { flow: run.workflowId } }" class="back-btn" aria-label="返回运行记录"
            ><UIcon name="i-lucide-arrow-left"
          /></RouterLink>
          <div class="grid leading-tight">
            <strong class="text-sm">{{ run.name }}</strong>
            <small class="text-[11px] dim"
              >{{ dateTime(run.startedAt) }}<template v-if="run.source"> · {{ sourceLabels[run.source] }}</template
              ><template v-if="entryLabel"> · {{ entryLabel }}</template></small
            >
          </div>
          <span class="status" :class="{ online: run.status === 'success', danger: run.status === 'failed' }">{{
            runLabels[run.status]
          }}</span>
        </div>
        <FlowCanvas :key="run.id" v-model:selection="selection" :graph="run.workflow" :run="run" readonly />
      </section>
      <RunResultPanel v-model:selected="selected" class="!top-3 !w-[356px]" :run="run" />
    </div>
  </main>
  <main v-else class="page">
    <h1>运行记录不存在</h1>
    <RouterLink to="/runs" class="text-link">返回运行记录</RouterLink>
  </main>
</template>
