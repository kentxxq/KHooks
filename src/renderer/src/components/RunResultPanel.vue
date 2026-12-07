<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useToast } from '@nuxt/ui/composables/useToast'
import type { Run, RunStep } from '../../../shared/ipc'
import { nodeLabel, nodeNames, outputFields, type FlowNode } from '../../../shared/workflow'
import { btnGhost, dateTime, formatDuration, runLabels } from '../model'
import { nodeIcons, nodeTones } from '../node-icons'
import RunCallDetails from './RunCallDetails.vue'

const selected = defineModel<string>('selected', { default: '' })
const props = withDefaults(defineProps<{ run?: Run; title?: string; closable?: boolean; showStatus?: boolean }>(), {
  title: '节点结果',
  closable: false,
  showStatus: false
})
const emit = defineEmits<{ close: [] }>()

const toast = useToast()
const onlyFailed = ref(false)
const outputMode = ref<'structured' | 'raw'>('structured')
const pickDefault = (steps: RunStep[]) => (steps.find((s) => s.error) ?? steps[0])?.nodeId ?? ''

watch(
  [() => props.run?.id, () => props.run?.steps.length ?? 0],
  ([id], [prevId]) => {
    const steps = props.run?.steps ?? []
    if (id !== prevId) {
      onlyFailed.value = false
      selected.value = pickDefault(steps)
    } else if (steps.length && (!selected.value || !steps.some((s) => s.nodeId === selected.value)))
      selected.value = pickDefault(steps)
  },
  { immediate: true }
)

const failedCount = computed(() => (props.run?.steps ?? []).filter((s) => Boolean(s.error)).length)
const visibleSteps = computed(() =>
  onlyFailed.value ? (props.run?.steps ?? []).filter((s) => Boolean(s.error)) : (props.run?.steps ?? [])
)
const result = computed(() => props.run?.steps.find((s) => s.nodeId === selected.value))
const findNode = (step: RunStep) => props.run?.workflow.nodes.find((item) => item.id === step.nodeId)
const stepLabel = (step: RunStep) => {
  const node = findNode(step)
  return props.run?.workflow && node
    ? nodeLabel(props.run.workflow, node)
    : (nodeNames[step.type as FlowNode['type']] ?? step.type)
}
const stepIcon = (step: RunStep) => nodeIcons[step.type as FlowNode['type']] ?? 'i-lucide-box'
const stepData = (step: RunStep) =>
  !step.details
    ? step.output
    : { ...step.details, ...(typeof step.output === 'object' && step.output !== null ? step.output : undefined) }

function structuredFields(step: RunStep) {
  const data = stepData(step)
  if (data === undefined) return []
  if (data === null || typeof data !== 'object' || Array.isArray(data))
    return [
      {
        key: 'output',
        label: '输出结果',
        complex: typeof data === 'object' && data !== null,
        display: typeof data === 'string' ? data : JSON.stringify(data, null, 2)
      }
    ]
  const node = findNode(step)
  const labelMap = new Map(
    node
      ? outputFields(node, undefined, props.run?.workflow)
          .filter((f) => !f.key.includes('.'))
          .map((f) => [f.key, f.label])
      : []
  )
  return Object.entries(data as Record<string, unknown>).map(([key, value]) => {
    const complex = typeof value === 'object' && value !== null
    const display =
      typeof value === 'string'
        ? value
        : typeof value === 'boolean'
          ? value
            ? 'true（是）'
            : 'false（否）'
          : complex
            ? JSON.stringify(value, null, 2)
            : String(value)
    return {
      key,
      label: labelMap.get(key) ?? key,
      complex: complex || display.length > 80 || display.includes('\n'),
      display
    }
  })
}

async function copyText(text: string, label = '内容') {
  try {
    await navigator.clipboard.writeText(text)
    toast.add({ title: `已复制${label}`, color: 'success' })
  } catch {
    toast.add({ title: '复制失败', color: 'error' })
  }
}
</script>

<template>
  <aside
    class="inspector panel-floating absolute right-3 top-[68px] bottom-3.5 w-[430px] max-[900px]:w-[min(360px,calc(100%-24px))] z-20 flex flex-col overflow-hidden"
  >
    <div class="panel-head">
      <UIcon name="i-lucide-list-checks" class="shrink-0 text-[var(--ui-text-toned)]" />
      <span class="truncate">{{ title }}</span>
      <span v-if="run" class="dim text-xs tabular-nums shrink-0">{{ run.steps.length }} 步</span>
      <span
        v-if="showStatus"
        class="status gap-1 px-2 py-0.5 text-[11px] shrink-0"
        :class="{ online: run?.status === 'success', danger: run?.status === 'failed' }"
      >
        <UIcon v-if="!run || run.status === 'running'" name="i-lucide-loader-circle" class="animate-spin" />
        {{ run ? runLabels[run.status] : '等待执行' }}
      </span>
      <div class="ml-auto flex items-center gap-1 shrink-0">
        <UButton
          v-if="failedCount > 0"
          size="xs"
          :color="onlyFailed ? 'error' : 'neutral'"
          :variant="onlyFailed ? 'soft' : 'ghost'"
          @click="onlyFailed = !onlyFailed"
          >失败 {{ failedCount }}</UButton
        >
        <UButton v-if="closable" v-bind="btnGhost" icon="i-lucide-x" aria-label="关闭运行面板" @click="emit('close')" />
      </div>
    </div>

    <div
      class="flex-none max-h-[36%] overflow-y-auto [scrollbar-gutter:stable] p-2 border-b border-[var(--line)] flex flex-col gap-1"
    >
      <button
        v-for="step in visibleSteps"
        :key="step.nodeId"
        type="button"
        class="w-full flex items-center gap-2 px-2.5 py-[7px] rounded-lg border border-transparent text-left text-[13px] hover:bg-[var(--ui-bg-muted)] transition-colors"
        :class="{ '!bg-[var(--ui-bg-elevated)] !border-[var(--accent)]': selected === step.nodeId }"
        @click="selected = step.nodeId"
      >
        <span
          class="w-[18px] h-[18px] rounded-full grid place-items-center text-[11px] tabular-nums shrink-0"
          :class="step.error ? 'bg-[var(--danger-bg)] text-[var(--danger)]' : 'bg-[var(--ui-bg-muted)] dim'"
          >{{ (props.run?.steps.findIndex((i) => i.nodeId === step.nodeId) ?? -1) + 1 }}</span
        >
        <span class="node-icon !w-6 !h-6 !text-[13px] !rounded-md" :data-tone="nodeTones[step.type as FlowNode['type']]"
          ><UIcon :name="stepIcon(step)" mode="svg"
        /></span>
        <span class="flex-1 min-w-0 font-medium truncate">{{ stepLabel(step) }}</span>
        <span class="text-[11px] dim tabular-nums shrink-0">{{ formatDuration(step.startedAt, step.finishedAt) }}</span>
        <UIcon
          :name="step.error ? 'i-lucide-circle-x' : 'i-lucide-circle-check'"
          :class="step.error ? 'text-[var(--danger)]' : 'text-[var(--success)]'"
          class="shrink-0"
        />
      </button>
      <p v-if="!visibleSteps.length" class="dim text-xs p-3 text-center">
        {{ !run ? '等待执行…' : run.status === 'running' && !run.steps.length ? '正在执行…' : '暂无符合条件的节点' }}
      </p>
    </div>

    <div class="flex-1 min-h-0 overflow-auto [scrollbar-gutter:stable]">
      <div v-if="result" class="p-3.5 flex flex-col gap-3">
        <div class="kv-box flex flex-col gap-2">
          <div class="flex items-center gap-2.5">
            <span class="node-icon" :data-tone="nodeTones[result.type as FlowNode['type']]"
              ><UIcon :name="stepIcon(result)" mode="svg"
            /></span>
            <div class="min-w-0 flex-1">
              <strong class="block truncate">{{ stepLabel(result) }}</strong>
              <small class="dim tabular-nums"
                >{{ formatDuration(result.startedAt, result.finishedAt)
                }}<template v-if="result.attempts !== undefined"> · {{ result.attempts }} 次尝试</template></small
              >
            </div>
            <span class="status" :class="result.error ? 'danger' : 'online'">{{ result.error ? '失败' : '成功' }}</span>
          </div>
          <div v-if="result.startedAt || result.finishedAt" class="flex gap-3 flex-wrap text-[11px] dim tabular-nums">
            <span v-if="result.startedAt">起 {{ dateTime(result.startedAt) }}</span>
            <span v-if="result.finishedAt">止 {{ dateTime(result.finishedAt) }}</span>
          </div>
        </div>

        <div
          v-if="result.error"
          class="error-box px-3 py-2.5 rounded-[9px] bg-[var(--danger-bg)] border border-[var(--danger-border)]"
        >
          <div class="row-between mb-1">
            <span class="text-[var(--danger)] font-semibold flex items-center gap-1"
              ><UIcon name="i-lucide-alert-circle" /> 错误信息</span
            >
            <UButton v-bind="btnGhost" icon="i-lucide-copy" @click="copyText(result.error, '错误信息')" />
          </div>
          <p class="text-[var(--danger)] whitespace-pre-wrap wrap-anywhere text-xs">{{ result.error }}</p>
        </div>

        <div v-if="result.notification" class="kv-box">
          <div class="flex items-center gap-1 font-semibold mb-1"><UIcon name="i-lucide-bell" /> 通知内容</div>
          <div class="grid gap-1 text-xs">
            <strong>{{ result.notification.title }}</strong>
            <p class="dim whitespace-pre-wrap wrap-anywhere">{{ result.notification.body }}</p>
          </div>
        </div>

        <RunCallDetails
          v-if="result.calls?.length || result.iterations?.length"
          :calls="result.calls"
          :iterations="result.iterations"
        />

        <div v-if="stepData(result) !== undefined" class="flex flex-col gap-2">
          <div class="row-between">
            <span class="font-semibold text-xs">输出数据</span>
            <div class="flex items-center gap-1">
              <UButton
                size="xs"
                :color="outputMode === 'structured' ? 'primary' : 'neutral'"
                :variant="outputMode === 'structured' ? 'soft' : 'ghost'"
                @click="outputMode = 'structured'"
                >结构化</UButton
              >
              <UButton
                size="xs"
                :color="outputMode === 'raw' ? 'primary' : 'neutral'"
                :variant="outputMode === 'raw' ? 'soft' : 'ghost'"
                @click="outputMode = 'raw'"
                >JSON</UButton
              >
              <UButton
                v-bind="btnGhost"
                icon="i-lucide-copy"
                @click="copyText(JSON.stringify(stepData(result), null, 2), '输出 JSON')"
              />
            </div>
          </div>
          <div v-if="outputMode === 'structured'" class="flex flex-col gap-1.5">
            <div
              v-for="field in structuredFields(result)"
              :key="field.key"
              class="flex justify-between px-2.5 py-[7px] rounded-lg bg-[var(--ui-bg-muted)] border border-[var(--line)] text-xs"
              :class="field.complex ? 'flex-col items-stretch gap-1.5' : 'items-baseline gap-2.5'"
            >
              <div class="flex items-center gap-1.5 dim shrink-0">
                <span>{{ field.label }}</span>
                <code
                  v-if="field.label !== field.key"
                  class="font-mono text-[10px] px-1.5 py-px rounded bg-[var(--surface)] border border-[var(--line)]"
                  >{{ field.key }}</code
                >
              </div>
              <pre v-if="field.complex" class="code-box">{{ field.display }}</pre>
              <span v-else class="font-medium text-right font-mono wrap-anywhere">{{ field.display }}</span>
            </div>
          </div>
          <pre v-else class="mt-2.5 p-2.5 rounded-[7px] bg-[var(--ui-bg-muted)] overflow-auto text-xs font-mono">{{
            JSON.stringify(stepData(result), null, 2)
          }}</pre>
        </div>
      </div>
      <div v-else class="h-full min-h-[140px] grid place-items-center content-center gap-2 text-xs dim">
        <UIcon
          :name="!run || run.status === 'running' ? 'i-lucide-loader-circle' : 'i-lucide-mouse-pointer-click'"
          :class="{ 'animate-spin': !run || run.status === 'running' }"
        />
        <span>{{
          !run
            ? '等待开始执行…'
            : run.status === 'running' && !run.steps.length
              ? '流程正在执行…'
              : '点击上方步骤或画布节点查看结果'
        }}</span>
      </div>
    </div>
  </aside>
</template>
