<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { Run, RunSource } from '../../../shared/ipc'
import { btnSmGhost, btnSmOut, dateTime, formatDuration, runLabels, sourceLabels, useDesktop } from '../model'

type StatusFilter = 'all' | 'success' | 'failed' | 'running' | 'aborted'
const route = useRoute()
const router = useRouter()
const store = useDesktop()
const search = ref('')
const statusFilter = ref<StatusFilter>('all')
const sourceFilter = ref<'all' | RunSource>('all')
const flowFilter = ref(typeof route.query.flow === 'string' && route.query.flow ? route.query.flow : 'all')
const page = ref(1)
const pageSize = ref(10)
const pageSizeOptions = [10, 20, 50].map((v) => ({ label: `${v} 条/页`, value: v }))
const sourceSelectItems = [
  { label: '全部来源', value: 'all' },
  ...Object.entries(sourceLabels).map(([value, label]) => ({ value, label }))
]

watch(
  () => route.query.flow,
  (v) => (flowFilter.value = typeof v === 'string' && v ? v : 'all')
)
function setFlowFilter(next: string) {
  flowFilter.value = next
  if (next === 'all') {
    if (route.query.flow) void router.replace({ name: 'runs' })
  } else if (route.query.flow !== next) void router.replace({ name: 'runs', query: { flow: next } })
}

const allRuns = computed(() => store.data?.runs ?? [])
const flowCategories = computed(() => {
  const counts = new Map((store.data?.workflows ?? []).map((wf) => [wf.id, { id: wf.id, name: wf.name, count: 0 }]))
  for (const run of allRuns.value) {
    const existing = counts.get(run.workflowId)
    if (existing) existing.count++
    else counts.set(run.workflowId, { id: run.workflowId, name: run.name, count: 1 })
  }
  return Array.from(counts.values()).filter((i) => i.count > 0 || i.id === flowFilter.value)
})
const flowSelectItems = computed(() => [
  { label: `全部流程 (${allRuns.value.length})`, value: 'all' },
  ...flowCategories.value.map((i) => ({ label: `${i.name} (${i.count})`, value: i.id }))
])
const activeFlow = computed(() => flowCategories.value.find((i) => i.id === flowFilter.value))

const runsByFlowAndSearch = computed(() => {
  const q = search.value.trim().toLowerCase()
  return allRuns.value.filter(
    (run) =>
      (flowFilter.value === 'all' || run.workflowId === flowFilter.value) &&
      (sourceFilter.value === 'all' || run.source === sourceFilter.value) &&
      (!q ||
        run.name.toLowerCase().includes(q) ||
        run.id.toLowerCase().includes(q) ||
        run.steps.some(
          (s) =>
            s.type.toLowerCase().includes(q) || s.nodeId.toLowerCase().includes(q) || s.error?.toLowerCase().includes(q)
        ))
  )
})

const matchesStatus = (run: Run, f: StatusFilter) =>
  f === 'all' ? true : f === 'aborted' ? run.status === 'interrupted' || run.status === 'cancelled' : run.status === f
const activeTabCls = 'bg-[var(--surface)] text-[var(--ui-text-highlighted)] border-[var(--accent)] font-semibold'
const statusTabs = computed(() => {
  const counts = { all: runsByFlowAndSearch.value.length, success: 0, failed: 0, running: 0, aborted: 0 }
  for (const r of runsByFlowAndSearch.value)
    counts[r.status === 'interrupted' || r.status === 'cancelled' ? 'aborted' : r.status]++
  return [
    { id: 'all' as const, label: '全部', count: counts.all, cls: activeTabCls },
    {
      id: 'success' as const,
      label: '成功',
      count: counts.success,
      cls: 'text-[var(--success)] border-[var(--success-border)] bg-[var(--success-bg)] font-semibold'
    },
    {
      id: 'failed' as const,
      label: '失败',
      count: counts.failed,
      cls: 'text-[var(--danger)] border-[var(--danger-border)] bg-[var(--danger-bg)] font-semibold'
    },
    { id: 'running' as const, label: '执行中', count: counts.running, cls: activeTabCls },
    { id: 'aborted' as const, label: '已中断', count: counts.aborted, cls: activeTabCls }
  ]
})

const filteredRuns = computed(() => runsByFlowAndSearch.value.filter((run) => matchesStatus(run, statusFilter.value)))
const totalPages = computed(() => Math.max(1, Math.ceil(filteredRuns.value.length / pageSize.value)))
watch([search, statusFilter, sourceFilter, flowFilter, pageSize], () => (page.value = 1))
watch(totalPages, (max) => (page.value > max ? (page.value = max) : undefined))
const pagedRuns = computed(() =>
  filteredRuns.value.slice((page.value - 1) * pageSize.value, page.value * pageSize.value)
)
const hasActiveFilters = computed(
  () =>
    Boolean(search.value.trim()) ||
    statusFilter.value !== 'all' ||
    sourceFilter.value !== 'all' ||
    flowFilter.value !== 'all'
)
function resetFilters() {
  search.value = ''
  statusFilter.value = 'all'
  sourceFilter.value = 'all'
  setFlowFilter('all')
  page.value = 1
}

const timelineGroups = computed(() => {
  const now = new Date()
  const today = now.toDateString()
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString()
  const map = new Map<string, { key: string; label: string; items: Run[] }>()
  for (const run of pagedRuns.value) {
    const date = new Date(run.startedAt)
    const key = date.toDateString()
    const label =
      key === today
        ? '今天'
        : key === yesterday
          ? '昨天'
          : date.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })
    let group = map.get(key)
    if (!group) map.set(key, (group = { key, label, items: [] }))
    group.items.push(run)
  }
  return [...map.values()]
})
</script>

<template>
  <div class="h-full overflow-y-auto [scrollbar-gutter:stable]">
    <main class="page flex flex-col gap-4">
      <div class="row-between flex-wrap gap-4 mb-0.5">
        <div>
          <h1>运行记录</h1>
          <p class="dim mt-1.5">
            <template v-if="activeFlow">{{ activeFlow.name }} · </template>共 {{ filteredRuns.length }} 条<template
              v-if="filteredRuns.length !== allRuns.length"
              >（总计 {{ allRuns.length }} 条）</template
            >
          </p>
        </div>
        <UButton v-if="route.query.flow" to="/runs" v-bind="btnSmOut">查看全部</UButton>
      </div>

      <section class="surface px-3.5 py-3 flex flex-col gap-2.5">
        <div class="row flex-wrap">
          <UInput
            v-model="search"
            size="sm"
            icon="i-lucide-search"
            placeholder="搜索流程名、ID、节点或报错..."
            class="w-[260px] flex-[1_1_200px] max-w-[360px]"
          />
          <USelect
            :model-value="flowFilter"
            :items="flowSelectItems"
            size="sm"
            class="w-[190px]"
            @update:model-value="setFlowFilter(String($event))"
          />
          <USelect v-model="sourceFilter" :items="sourceSelectItems" size="sm" class="w-[120px]" />
          <UButton
            v-bind="btnSmGhost"
            icon="i-lucide-rotate-ccw"
            :disabled="!hasActiveFilters"
            class="ml-auto"
            @click="resetFilters"
            >重置</UButton
          >
        </div>
        <div class="flex items-center gap-1.5 flex-wrap">
          <button
            v-for="tab in statusTabs"
            :key="tab.id"
            type="button"
            class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs border transition-colors"
            :class="
              statusFilter === tab.id
                ? tab.cls
                : 'dim bg-[var(--ui-bg-muted)] border-[var(--line)] hover:text-[var(--ui-text-highlighted)] hover:border-[var(--ui-border-accented)]'
            "
            @click="statusFilter = tab.id"
          >
            <span>{{ tab.label }}</span><span class="text-[11px] opacity-80 tabular-nums">{{ tab.count }}</span>
          </button>
        </div>
      </section>

      <div v-if="timelineGroups.length" class="flex flex-col gap-4">
        <section v-for="group in timelineGroups" :key="group.key" class="stack">
          <div class="flex items-baseline gap-2 px-1 font-[650] text-[13px]">
            <span>{{ group.label }}</span><span class="dim text-xs tabular-nums">{{ group.items.length }} 条</span>
          </div>
          <div class="surface overflow-hidden divide-y divide-[var(--line)]">
            <RouterLink
              v-for="run in group.items"
              :key="run.id"
              :to="{ name: 'run', params: { id: run.id } }"
              class="flex items-center gap-3.5 px-4 py-3 hover:bg-[var(--ui-bg-muted)] transition-colors"
            >
              <span class="w-16 text-xs tabular-nums dim shrink-0" :title="dateTime(run.startedAt)">{{
                new Date(run.startedAt).toLocaleTimeString('zh-CN', { hour12: false })
              }}</span>
              <span class="grid place-items-center w-3.5 shrink-0"
                ><span
                  class="w-[9px] h-[9px] rounded-full"
                  :class="
                    run.status === 'success'
                      ? 'bg-[var(--success)]'
                      : run.status === 'failed'
                        ? 'bg-[var(--danger)]'
                        : 'bg-[var(--dim)]'
                  "
              /></span>
              <div class="flex-1 min-w-0 grid gap-1">
                <div class="row min-w-0">
                  <strong class="truncate">{{ run.name }}</strong>
                  <span
                    v-if="run.source"
                    class="inline-flex items-center w-fit px-[7px] py-0.5 rounded-md text-[11px] text-[var(--ui-text-toned)] bg-[var(--ui-bg-muted)] border border-[var(--line)] whitespace-nowrap"
                    >{{ sourceLabels[run.source] }}</span
                  >
                  <span class="status" :class="{ online: run.status === 'success', danger: run.status === 'failed' }">{{
                    runLabels[run.status]
                  }}</span>
                </div>
                <div class="flex items-center gap-1.5 text-xs dim min-w-0">
                  <span class="tabular-nums"
                    >耗时
                    {{ formatDuration(run.startedAt, run.finishedAt, run.status === 'running' ? '进行中' : '—') }}</span
                  >
                  <span>·</span><span class="tabular-nums">{{ run.steps.length }} 个已执行节点</span>
                  <template v-if="run.steps.find((s) => s.error)?.error"
                    ><span>·</span
                    ><span class="text-[var(--danger)] truncate">{{
                      run.steps.find((s) => s.error)?.error
                    }}</span></template
                  >
                </div>
              </div>
              <UIcon name="i-lucide-chevron-right" class="dim shrink-0" />
            </RouterLink>
          </div>
        </section>
      </div>
      <div v-else class="surface min-h-[315px] grid place-items-center content-center gap-[13px]">
        <span class="empty-icon"><UIcon name="i-lucide-history" /></span>
        <h2>{{ allRuns.length ? '没有匹配的运行记录' : '暂无运行记录' }}</h2>
        <UButton v-if="hasActiveFilters" color="neutral" variant="soft" size="sm" @click="resetFilters"
          >清空筛选</UButton
        >
      </div>

      <footer v-if="filteredRuns.length" class="row-between flex-wrap pt-1 pb-2">
        <span class="dim text-xs tabular-nums"
          >第 {{ (page - 1) * pageSize + 1 }}–{{ Math.min(page * pageSize, filteredRuns.length) }} 条，共
          {{ filteredRuns.length }} 条</span
        >
        <div class="row">
          <USelect v-model="pageSize" :items="pageSizeOptions" size="xs" class="w-24" />
          <UPagination
            v-model:page="page"
            :total="filteredRuns.length"
            :items-per-page="pageSize"
            :sibling-count="1"
            size="xs"
          />
        </div>
      </footer>
    </main>
  </div>
</template>
