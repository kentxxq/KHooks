<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, useTemplateRef, watch } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute } from 'vue-router'
import { useToast } from '@nuxt/ui/composables/useToast'
import type { Connection, XYPosition } from '@xyflow/vue'
import {
  busyPolicies,
  createNode,
  executionEntries,
  inputOf,
  isEntry,
  isTrigger,
  nodeNames,
  validateConnections,
  validateWorkflow,
  workflowSchema,
  type FlowEdge,
  type FlowNode,
  type Graph,
  type Workflow
} from '../../../shared/workflow'
import { builtinWorkflow } from '../../../shared/builtin-workflows'
import {
  allWorkflows,
  btnGhost,
  btnOut,
  btnSmGhost,
  btnSmOut,
  btnSoft,
  copy,
  defaultInputsJson,
  desktop,
  entryOptions,
  findWorkflow,
  nodeDragKey,
  nodeDragType,
  parseJsonObject,
  runTask,
  useDesktop,
  type LibraryNode,
  type SubWorkflowEntry
} from '../model'
import { nodeIcons, nodeTones } from '../node-icons'
import CopyWorkflowDialog from '../components/CopyWorkflowDialog.vue'
import FlowCanvas from '../components/FlowCanvas.vue'
import NodeConfig from '../components/NodeConfig.vue'
import RunEntryDialog from '../components/RunEntryDialog.vue'
import RunResultPanel from '../components/RunResultPanel.vue'

const route = useRoute()
const store = useDesktop()
const toast = useToast()
const builtin = computed(() => builtinWorkflow(String(route.params.id)))
const saved = computed(() => findWorkflow(String(route.params.id), store.data?.workflows))
const draft = ref<Workflow>()
const flowCanvas = useTemplateRef<InstanceType<typeof FlowCanvas>>('flowCanvas')
const selection = ref<{ nodes: string[]; edges: string[] }>({ nodes: [], edges: [] })
const previewType = ref<FlowNode['type']>()
const draggedNode = ref<LibraryNode>()
const nodeSearch = ref('')
const pending = ref<'save' | 'enable' | 'disable' | 'run' | 'reload' | 'revise'>()
const copySource = ref<Workflow>()
const aiOpen = ref(false)
const aiPrompt = ref('')
const aiDebug = ref(false)
const aiDebugEntry = ref<string>()
const aiDebugInputs = ref('{}')
const aiDebugEntries = computed(() => (draft.value ? entryOptions(draft.value) : []))
const aiDebugFields = computed(() => (draft.value && inputOf(draft.value)?.fields) || [])
const canAiDebug = computed(() => !saved.value?.enabled && aiDebugEntries.value.length > 0)
const aiReady = computed(() =>
  Boolean(store.data?.settings?.aiUrl && store.data.settings.aiModel && store.data.settings.hasAiKey)
)
const busy = computed(() => pending.value !== undefined)
const locked = computed(() => busy.value || Boolean(builtin.value))
const nameError = ref('')
const dirty = computed(() =>
  Boolean(draft.value && saved.value && JSON.stringify(draft.value) !== JSON.stringify(saved.value))
)
const node = computed(() =>
  selection.value.nodes.length === 1 ? draft.value?.nodes.find((n) => n.id === selection.value.nodes[0]) : undefined
)
const preview = computed(() => previewType.value && createNode(previewType.value, '', 0, 0))
const active = computed(() => preview.value ?? node.value)
const hasEntry = computed(() => draft.value?.nodes.some(isEntry))
const hasTrigger = computed(() => draft.value?.nodes.some(isTrigger))
const runSaved = computed(() => Boolean(saved.value && (saved.value.enabled || !dirty.value)))
const runGraph = computed(() => (runSaved.value ? saved.value : draft.value))
const canRun = computed(() => Boolean(runGraph.value && executionEntries(runGraph.value).length))
const runChoice = ref<{ flow: Workflow; saved: boolean }>()
const previewInputs = ref('{}')
const inputDialog = ref(false)
const activeRunTaskId = ref<string>()
const runPanelOpen = ref(false)
const runSelected = ref('')
const activeRun = computed(() =>
  activeRunTaskId.value ? store.data?.runs.find((i) => i.taskId === activeRunTaskId.value) : undefined
)
const moreOpen = ref(false)
const inspectorDismissed = ref(false)
const confirmDialog = ref<{
  title: string
  description: string
  confirmLabel: string
  resolve: (ok: boolean) => void
}>()
const showInspector = computed(
  () =>
    !runPanelOpen.value &&
    !inspectorDismissed.value &&
    Boolean(active.value || selection.value.nodes.length > 1 || selection.value.edges.length)
)
const busyPolicyOptions = Object.entries(busyPolicies).map(([value, label]) => ({ value, label }))
const select = (id = '') => {
  previewType.value = undefined
  selection.value = { nodes: id ? [id] : [], edges: [] }
}
const nodeUses: Partial<Record<FlowNode['type'], string>> = {
  manual: '点击「手动运行」时执行流程。',
  condition: '比较上游字段的值，根据结果走「是」或「否」分支。',
  delay: '等待设定的秒数，再执行下一个节点。',
  data: '设置一个 JSON 值，供下游节点引用。',
  notification: '在 Windows 上显示一条系统通知。'
}
const libraryGroups = [
  { label: '触发器', types: ['manual', 'interval', 'fileWatch', 'system'] },
  { label: '输入与输出', types: ['input', 'output'] },
  { label: '逻辑', types: ['condition', 'parallel', 'collect', 'vote', 'delay', 'data', 'extract', 'valueChange'] },
  { label: '操作', types: ['httpPoll', 'http', 'notification', 'fileRead', 'fileWrite', 'fileCopy', 'llm'] }
] as const
const filteredGroups = computed(() => {
  const q = nodeSearch.value.trim().toLowerCase()
  return q
    ? libraryGroups
        .map((g) => ({
          ...g,
          types: g.types.filter((t) => nodeNames[t].toLowerCase().includes(q) || t.toLowerCase().includes(q))
        }))
        .filter((g) => g.types.length)
    : libraryGroups
})
const subWorkflows = computed<SubWorkflowEntry[]>(() => {
  const q = nodeSearch.value.trim().toLowerCase()
  return allWorkflows(store.data?.workflows)
    .filter(
      (f) =>
        f.id !== draft.value?.id &&
        !validateWorkflow(f) &&
        (!q || f.name.toLowerCase().includes(q) || nodeNames.call.toLowerCase().includes(q))
    )
    .map((f) => ({
      id: f.id,
      name: f.name,
      args: Object.fromEntries((inputOf(f)?.fields ?? []).map(({ key }) => [key, 'null']))
    }))
})

watch(
  saved,
  (current, previous) => {
    if (!current) return void (draft.value = undefined)
    if (current.id !== previous?.id) {
      nameError.value = ''
      select()
      activeRunTaskId.value = undefined
      runPanelOpen.value = false
      runSelected.value = ''
      aiOpen.value = false
    }
    if (current.id !== previous?.id || !draft.value || JSON.stringify(draft.value) === JSON.stringify(previous))
      draft.value = copy(current)
    else draft.value.enabled = current.enabled
  },
  { immediate: true }
)

const askConfirm = (opts: { title: string; description: string; confirmLabel: string }) =>
  new Promise<boolean>((resolve) => {
    confirmDialog.value = { ...opts, resolve }
  })
const resolveConfirm = (ok: boolean) => {
  const c = confirmDialog.value
  if (!c) return
  confirmDialog.value = undefined
  c.resolve(ok)
}
const canNavigate = () =>
  !dirty.value ||
  askConfirm({
    title: '未保存的修改',
    description: '当前流程有未保存的修改，离开后修改将丢失，确定离开？',
    confirmLabel: '离开'
  })
onBeforeRouteLeave(canNavigate)
onBeforeRouteUpdate(canNavigate)

function handleKeydown(event: KeyboardEvent): void {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return
  const key = event.key.toLowerCase()
  if (key === 'a') {
    const t = event.target
    if (
      !draft.value ||
      event.defaultPrevented ||
      (t instanceof Element && t.closest('input, textarea, [role="dialog"], [role="alertdialog"]')) ||
      (t instanceof HTMLElement && t.isContentEditable)
    )
      return
    event.preventDefault()
    if (!event.repeat) updateSelection({ nodes: draft.value.nodes.map(({ id }) => id), edges: [] })
  } else if (key === 's') {
    event.preventDefault()
    if (!draft.value || locked.value || event.repeat) return
    if (dirty.value) void perform('save')
    else toast.add({ title: '保存成功', color: 'success' })
  }
}
onMounted(() => window.addEventListener('keydown', handleKeydown))
onUnmounted(() => window.removeEventListener('keydown', handleKeydown))

function updateSelection(current: typeof selection.value): void {
  selection.value = current
  if (current.nodes.length || current.edges.length) previewType.value = undefined
  if (runPanelOpen.value && current.nodes.length === 1) runSelected.value = current.nodes[0]
}
const canAdd = (type: FlowNode['type']) => {
  const flow = draft.value
  if (!flow || locked.value) return false
  if (type === 'input') return !hasEntry.value
  return isTrigger({ type }) ? !inputOf(flow) : type !== 'output' || !flow.nodes.some((n) => n.type === type)
}
function startDrag(event: DragEvent, source: LibraryNode): void {
  if (!event.dataTransfer || !canAdd(typeof source === 'string' ? source : 'call')) return event.preventDefault()
  draggedNode.value = source
  event.dataTransfer.effectAllowed = 'copy'
  event.dataTransfer.setData(nodeDragType, nodeDragKey(source))
}
function addNode(source: LibraryNode, position?: XYPosition): void {
  const type = typeof source === 'string' ? source : 'call'
  const flow = draft.value
  if (!flow || !canAdd(type)) return
  const output = flow.nodes.find((item) => item.type === 'output')
  const existing = output ? flow.nodes.filter((item) => item !== output) : flow.nodes
  const addingInput = type === 'input'
  const x =
    position?.x ??
    (addingInput
      ? flow.nodes.reduce((l, i) => Math.min(l, i.x - 235), 0)
      : existing.length
        ? existing.reduce((r, i) => Math.max(r, i.x), -Infinity) + 235
        : 0)
  const y = position?.y ?? (existing.length > 0 && existing.length % 3 === 0 ? 125 : 0)
  if (!position && output && output.x < x + 235) output.x = x + 235
  const id = `${type}-${crypto.randomUUID().slice(0, 8)}`
  if (addingInput) {
    const incoming = new Set(flow.edges.map(({ to }) => to))
    const entries = flow.nodes.filter((item) => !incoming.has(item.id))
    if (entries.length === 1) flow.edges.push({ id: crypto.randomUUID(), from: id, to: entries[0].id, port: 'next' })
  }
  flow.nodes.push(
    typeof source === 'string'
      ? createNode(type, id, x, y)
      : { id, x, y, type: 'call', name: source.name, workflowId: source.id, args: { ...source.args } }
  )
  runPanelOpen.value = false
  select(id)
}
function connect(connection: Connection): void {
  const flow = draft.value
  if (!flow || locked.value) return
  const edge: FlowEdge = {
    id: crypto.randomUUID(),
    from: connection.source,
    to: connection.target,
    port: (connection.sourceHandle ?? 'next') as FlowEdge['port']
  }
  const issue = validateConnections({ ...flow, edges: [...flow.edges, edge] })
  if (issue) toast.add({ title: issue, color: 'error' })
  else {
    flow.edges.push(edge)
    select(edge.to)
  }
}
function move(positions: { id: string; x: number; y: number }[]): void {
  if (!draft.value || locked.value) return
  for (const p of positions) {
    const cur = draft.value.nodes.find((i) => i.id === p.id)
    if (cur) Object.assign(cur, p)
  }
}
function removeSelection({ nodes, edges } = selection.value): void {
  if (!draft.value || locked.value) return
  const removed = new Set(nodes)
  draft.value.nodes = draft.value.nodes.filter((n) => !removed.has(n.id))
  draft.value.edges = draft.value.edges.filter(
    (e) => !edges.includes(e.id) && !removed.has(e.from) && !removed.has(e.to)
  )
  select()
}
const changeNode = (next: FlowNode) => {
  if (!locked.value && draft.value) draft.value.nodes = draft.value.nodes.map((i) => (i.id === next.id ? next : i))
}

async function perform(
  action: 'save' | 'enable' | 'disable' | 'run',
  withInputs = false,
  picked?: { flow: Workflow; saved: boolean; entryNodeId: string }
): Promise<void> {
  if (!draft.value || locked.value) return
  const target = action === 'run' ? (picked?.flow ?? runGraph.value) : draft.value
  if (!target || target.id !== draft.value.id) return
  const useSaved = action === 'run' && (picked?.saved ?? runSaved.value)
  if (action === 'run' && !picked && executionEntries(target).length > 1)
    return void (runChoice.value = { flow: copy(target), saved: useSaved })
  if (action === 'run' && (inputOf(target)?.fields ?? []).length && !withInputs) {
    previewInputs.value = defaultInputsJson(target)
    return void (inputDialog.value = true)
  }
  if (action !== 'disable' && !useSaved && !target.name.trim()) return void (nameError.value = '请输入流程名称')
  const snapshot = copy(target)
  await runTask(
    pending,
    action,
    async () => {
      if (action === 'save' || (action === 'enable' && dirty.value)) {
        await desktop.save(snapshot)
        if (draft.value?.id === snapshot.id)
          draft.value = workflowSchema.parse({ ...snapshot, enabled: draft.value.enabled })
        await store.refresh()
        if (action === 'save') toast.add({ title: '保存成功', color: 'success' })
      }
      if (action === 'enable' || action === 'disable') {
        await desktop.enable(snapshot.id, action === 'enable')
        await store.refresh()
      }
      if (action === 'run') {
        const taskId = await desktop.run(
          snapshot.id,
          useSaved ? undefined : { name: snapshot.name, nodes: snapshot.nodes, edges: snapshot.edges },
          withInputs ? parseJsonObject(previewInputs.value) : undefined,
          picked?.entryNodeId
        )
        inputDialog.value = false
        if (taskId) {
          activeRunTaskId.value = taskId
          runSelected.value = ''
          runPanelOpen.value = true
          previewType.value = undefined
        }
        await store.refresh()
      }
    },
    toast
  )
}

async function reloadWorkflow(): Promise<void> {
  const id = draft.value?.id
  if (!id || busy.value) return
  if (
    dirty.value &&
    !(await askConfirm({
      title: '放弃未保存的修改',
      description: '重新加载将放弃当前未保存的修改，确定继续？',
      confirmLabel: '重新加载'
    }))
  )
    return
  await runTask(
    pending,
    'reload',
    async () => {
      const current = await desktop.getWorkflow(id)
      if (!current) throw new Error('流程不存在')
      await store.refresh()
      if (draft.value?.id !== id) return
      draft.value = copy(current)
      nameError.value = ''
      select()
    },
    toast
  )
}

function reviseWorkflow(): void {
  const current = draft.value
  if (!current || busy.value || !aiReady.value || !aiPrompt.value.trim()) return
  const { name, nodes, edges } = current
  const debug = aiDebug.value
  const entry = aiDebugEntry.value
  if (debug && (!canAiDebug.value || !entry)) return
  const snapshot = copy({ name, nodes, edges })
  void runTask(
    pending,
    'revise',
    async () => {
      const graph: Graph =
        debug && entry
          ? await desktop.reviseWithDebug(
              current.id,
              snapshot,
              aiPrompt.value,
              parseJsonObject(aiDebugInputs.value),
              entry
            )
          : await desktop.revise(aiPrompt.value, snapshot)
      if (draft.value?.id !== current.id) return
      if (
        draft.value !== current &&
        (draft.value.name !== name ||
          JSON.stringify(draft.value.nodes) !== JSON.stringify(nodes) ||
          JSON.stringify(draft.value.edges) !== JSON.stringify(edges))
      )
        throw new Error('流程已更新，请重新提交修改要求')
      draft.value = { ...draft.value, ...graph }
      nameError.value = ''
      select()
      aiOpen.value = false
      aiPrompt.value = ''
    },
    toast
  )
}

const openAi = () => {
  aiDebug.value = false
  aiDebugEntry.value = aiDebugEntries.value.length === 1 ? aiDebugEntries.value[0].value : undefined
  aiDebugInputs.value = defaultInputsJson(draft.value)
  aiOpen.value = true
}
const arrange = async () => {
  if (runPanelOpen.value) {
    runPanelOpen.value = false
    await nextTick()
  }
  flowCanvas.value?.arrangeNodes()
}
watch([() => selection.value.nodes.join(','), () => selection.value.edges.join(','), previewType], () => {
  if (active.value || selection.value.nodes.length > 1 || selection.value.edges.length) inspectorDismissed.value = false
})
watch(runSelected, (nodeId) => {
  if (runPanelOpen.value && nodeId && draft.value?.nodes.some((i) => i.id === nodeId))
    selection.value = { nodes: [nodeId], edges: [] }
})
</script>

<template>
  <main v-if="draft" class="editor h-full flex flex-col min-h-0">
    <div class="relative flex-1 min-h-0 overflow-hidden">
      <aside
        v-if="!builtin"
        class="panel-floating absolute left-3 top-[68px] bottom-3.5 w-60 z-20 flex flex-col overflow-hidden"
      >
        <div class="px-3 pt-3 pb-1 shrink-0">
          <UInput v-model="nodeSearch" size="sm" icon="i-lucide-search" placeholder="搜索节点..." class="w-full" />
        </div>
        <div class="flex-1 min-h-0 overflow-auto">
          <div v-for="group in filteredGroups" :key="group.label" class="px-3 pt-3 last:pb-3.5">
            <h3 class="text-xs text-[var(--dim)] mb-2 ml-1">{{ group.label }}</h3>
            <div
              v-for="kind in group.types"
              :key="kind"
              class="lib-item"
              :class="{ active: previewType === kind }"
              :data-tone="nodeTones[kind]"
            >
              <button
                type="button"
                class="lib-btn"
                :class="canAdd(kind) ? 'cursor-grab' : 'cursor-pointer'"
                :draggable="canAdd(kind)"
                :aria-pressed="previewType === kind"
                @click="
                  runPanelOpen = false;
                  select();
                  previewType = kind
                "
                @dragstart="startDrag($event, kind)"
                @dragend="draggedNode = undefined"
              >
                <span class="node-icon"><UIcon :name="nodeIcons[kind]" mode="svg" /></span>{{ nodeNames[kind] }}
              </button>
              <UButton
                v-bind="btnGhost"
                class="flex-none text-[var(--node-icon-color,var(--ui-text-toned))]"
                icon="i-lucide-plus"
                :aria-label="'添加' + nodeNames[kind]"
                :disabled="!canAdd(kind)"
                @click="addNode(kind)"
              />
            </div>
          </div>
          <div v-if="subWorkflows.length" class="px-3 pt-3 pb-3.5">
            <h3 class="text-xs text-[var(--dim)] mb-2 ml-1">子工作流</h3>
            <div v-for="item in subWorkflows" :key="item.id" class="lib-item" :data-tone="nodeTones.call">
              <button
                type="button"
                class="lib-btn"
                :class="canAdd('call') ? 'cursor-grab' : 'cursor-pointer'"
                :disabled="!canAdd('call')"
                :draggable="canAdd('call')"
                :aria-label="'添加子工作流 ' + item.name"
                @click="addNode(item)"
                @dragstart="startDrag($event, item)"
                @dragend="draggedNode = undefined"
              >
                <span class="node-icon"><UIcon :name="nodeIcons.call" mode="svg" /></span>
                <span class="grid min-w-0"><span class="truncate" :title="item.name">{{ item.name }}</span></span>
                <UIcon
                  name="i-lucide-plus"
                  class="ml-auto shrink-0 text-[var(--node-icon-color,var(--ui-text-toned))]"
                />
              </button>
            </div>
          </div>
        </div>
      </aside>

      <section class="absolute inset-0 flex flex-col bg-[var(--ui-bg-muted)]">
        <div class="canvas-island left-3 max-w-[calc(50%-20px)]">
          <RouterLink to="/" class="back-btn" aria-label="返回流程"><UIcon name="i-lucide-arrow-left" /></RouterLink>
          <div class="min-w-0 w-[min(20vw,210px)]">
            <strong v-if="builtin">{{ draft.name }}</strong>
            <UInput
              v-else
              id="flow-name"
              v-model="draft.name"
              variant="none"
              size="sm"
              :disabled="locked"
              :maxlength="100"
              aria-label="流程名称"
              :aria-invalid="Boolean(nameError)"
              :aria-describedby="nameError ? 'flow-name-error' : undefined"
              class="[&_input]:text-[15px] [&_input]:font-[650] [&_input]:truncate"
              @update:model-value="nameError = ''"
            />
            <p v-if="nameError" id="flow-name-error" class="err-txt" role="alert">{{ nameError }}</p>
          </div>
          <span v-if="builtin" class="status">内置只读</span>
          <span v-if="dirty" class="dirty-pill" title="有未保存修改">未保存</span>
          <span class="text-xs whitespace-nowrap pl-1.5 border-l border-[var(--line)] dim"
            >{{ draft.nodes.length }} 节点 · {{ draft.edges.length }} 连线</span
          >
        </div>

        <div v-if="builtin" class="canvas-island right-3">
          <UButton v-bind="btnSoft" icon="i-lucide-copy" :disabled="busy" @click="!busy && (copySource = builtin)"
            >复制并编辑</UButton
          >
        </div>
        <div v-else class="canvas-island right-3 !gap-1.5 !px-2 !py-[5px]">
          <UButton v-bind="btnSoft" icon="i-lucide-sparkles" :disabled="busy" @click="openAi">AI 修改</UButton>
          <span class="toolbar-sep" aria-hidden="true" />
          <div v-if="hasTrigger || draft.enabled" class="enable-pill" :class="{ active: draft.enabled }">
            <span class="w-1.5 h-1.5 rounded-full bg-current" aria-hidden="true" />
            <label for="flow-enable-switch" class="text-xs font-semibold cursor-pointer whitespace-nowrap">{{
              draft.enabled ? '已启用' : '未启用'
            }}</label>
            <USwitch
              id="flow-enable-switch"
              size="sm"
              color="success"
              :model-value="draft.enabled"
              :disabled="busy"
              :loading="pending === 'enable' || pending === 'disable'"
              aria-label="启用或停用流程"
              @update:model-value="perform(draft.enabled ? 'disable' : 'enable')"
            />
          </div>
          <UButton
            v-bind="btnSmOut"
            icon="i-lucide-play"
            :disabled="busy || !canRun"
            :loading="pending === 'run'"
            @click="perform('run')"
            >{{ hasTrigger ? '运行' : '手动运行' }}</UButton
          >
          <UTooltip text="保存 (Ctrl+S)">
            <UButton
              :color="dirty ? 'primary' : 'neutral'"
              :variant="dirty ? 'solid' : 'soft'"
              size="sm"
              icon="i-lucide-save"
              :disabled="busy || !dirty"
              :loading="pending === 'save'"
              @click="perform('save')"
              >保存</UButton
            >
          </UTooltip>
          <span class="toolbar-sep" aria-hidden="true" />
          <UPopover v-model:open="moreOpen" :content="{ align: 'end', sideOffset: 8 }">
            <UButton v-bind="btnSmGhost" icon="i-lucide-ellipsis-vertical" aria-label="流程选项" title="流程选项" />
            <template #content>
              <div class="w-56 p-2.5 grid gap-1.5">
                <div class="grid gap-1.5 px-0.5 pt-0.5 pb-2 border-b border-[var(--line)]">
                  <label class="text-xs dim">流程忙碌策略</label>
                  <USelect
                    class="w-full"
                    size="sm"
                    aria-label="流程忙碌策略"
                    :model-value="draft.busyPolicy ?? 'skip'"
                    :items="busyPolicyOptions"
                    :disabled="busy"
                    @update:model-value="draft.busyPolicy = $event as Workflow['busyPolicy']"
                  />
                </div>
                <UButton
                  v-bind="btnSmGhost"
                  icon="i-lucide-history"
                  class="w-full justify-start"
                  :to="{ name: 'runs', query: { flow: draft.id } }"
                  @click="moreOpen = false"
                  >运行记录</UButton
                >
                <UButton
                  v-bind="btnSmGhost"
                  icon="i-lucide-refresh-cw"
                  class="w-full justify-start"
                  :disabled="busy"
                  :loading="pending === 'reload'"
                  @click="
                    moreOpen = false;
                    reloadWorkflow()
                  "
                  >重新加载</UButton
                >
              </div>
            </template>
          </UPopover>
        </div>

        <div v-if="!builtin && selection.nodes.length > 1" class="absolute left-[264px] top-[68px] z-20">
          <UButton
            color="error"
            variant="soft"
            size="xs"
            icon="i-lucide-trash-2"
            :disabled="busy"
            @click="removeSelection()"
            >删除所选（{{ selection.nodes.length }}）</UButton
          >
        </div>

        <FlowCanvas
          ref="flowCanvas"
          :key="draft.id"
          :selection="selection"
          :graph="draft"
          :run="runPanelOpen ? activeRun : undefined"
          :readonly="locked"
          :dragged-node="draggedNode"
          :allow-arrange="!builtin"
          @update:selection="updateSelection"
          @connect="connect"
          @move="move"
          @drop-node="addNode"
          @pane-click="previewType = undefined"
          @remove-selection="removeSelection"
          @arrange="arrange"
        />
      </section>

      <RunResultPanel
        v-if="runPanelOpen"
        v-model:selected="runSelected"
        :run="activeRun"
        closable
        show-status
        @close="
          runPanelOpen = false;
          inspectorDismissed = true
        "
      />
      <aside
        v-else-if="showInspector"
        class="inspector panel-floating absolute right-3 top-[68px] bottom-3.5 w-[340px] z-20 flex flex-col overflow-hidden"
      >
        <div class="panel-head">
          <UIcon name="i-lucide-sliders-horizontal" class="text-[var(--ui-text-toned)]" />
          <span>节点配置</span>
          <UButton
            v-bind="btnGhost"
            class="ml-auto"
            icon="i-lucide-x"
            aria-label="关闭配置面板"
            @click="
              inspectorDismissed = true;
              select()
            "
          />
        </div>
        <div class="flex-1 min-h-0 overflow-auto p-4">
          <template v-if="active">
            <div class="row-between">
              <h2 class="row">
                <span class="node-icon" :data-tone="nodeTones[active.type]"
                  ><UIcon :name="nodeIcons[active.type]" mode="svg"
                /></span>
                {{ !preview && active.type === 'call' && active.name ? active.name : nodeNames[active.type] }}
              </h2>
              <template v-if="preview">
                <span class="dim">预览</span>
                <UButton
                  v-bind="btnGhost"
                  icon="i-lucide-plus"
                  :aria-label="'添加' + nodeNames[preview.type]"
                  :disabled="!canAdd(preview.type)"
                  @click="addNode(preview.type)"
                  >添加</UButton
                >
              </template>
              <UButton
                v-else-if="!builtin"
                color="neutral"
                variant="ghost"
                icon="i-lucide-trash-2"
                aria-label="删除节点"
                :disabled="busy"
                @click="removeSelection()"
              />
            </div>
            <p v-if="preview && nodeUses[preview.type]" class="mt-3 lbl">{{ nodeUses[preview.type] }}</p>
            <div v-else-if="node && (!builtin || node.name)" class="stack my-3.5">
              <label for="node-name" class="lbl">节点名称</label>
              <span v-if="builtin" id="node-name">{{ node.name }}</span>
              <UInput
                v-else
                id="node-name"
                :model-value="node.name ?? ''"
                :maxlength="100"
                :disabled="busy"
                class="w-full"
                @update:model-value="changeNode({ ...node, name: String($event) || undefined })"
              />
            </div>
            <NodeConfig
              :key="preview ? preview.type : active.id"
              :node="active"
              :graph="draft"
              :readonly="Boolean(preview) || locked"
              @change="changeNode"
            />
          </template>
          <h2 v-else-if="selection.nodes.length > 1">已选中 {{ selection.nodes.length }} 个节点</h2>
          <div v-else-if="selection.edges.length" class="row-between">
            <h2>{{ selection.edges.length === 1 ? '连线' : '已选中 ' + selection.edges.length + ' 条连线' }}</h2>
            <UButton
              v-if="!builtin"
              color="neutral"
              variant="ghost"
              icon="i-lucide-trash-2"
              aria-label="删除连线"
              :disabled="busy"
              @click="removeSelection()"
            />
          </div>
        </div>
      </aside>
    </div>

    <RunEntryDialog
      :graph="runChoice?.flow"
      @select="runChoice && perform('run', false, { ...runChoice, entryNodeId: $event })"
      @close="runChoice = undefined"
    />
    <UModal v-model:open="inputDialog" title="运行参数">
      <template #body
        ><label for="preview-inputs" class="lbl">JSON 参数</label
        ><UTextarea id="preview-inputs" v-model="previewInputs" :rows="6" class="w-full mt-2"
      /></template>
      <template #footer><UButton :loading="pending === 'run'" @click="perform('run', true)">运行</UButton></template>
    </UModal>
    <UModal
      :open="aiOpen"
      title="AI 修改流程"
      :close="!busy"
      :dismissible="!busy"
      @update:open="!busy && (aiOpen = $event)"
    >
      <template #body>
        <form id="revise-workflow-form" class="stack" @submit.prevent="reviseWorkflow">
          <label for="revise-workflow-prompt" class="lbl">修改要求</label>
          <UTextarea
            id="revise-workflow-prompt"
            v-model="aiPrompt"
            :rows="4"
            :maxlength="8000"
            :disabled="busy"
            class="w-full"
          />
          <UCheckbox
            v-if="canAiDebug"
            v-model="aiDebug"
            label="允许试跑候选流程并将节点结果交给 AI 验证"
            :disabled="busy"
          />
          <template v-if="aiDebug">
            <label for="ai-debug-entry" class="lbl">运行入口</label>
            <USelect
              id="ai-debug-entry"
              v-model="aiDebugEntry"
              :items="aiDebugEntries"
              :disabled="busy"
              class="w-full"
            />
            <template v-if="aiDebugFields.length">
              <label for="ai-debug-inputs" class="lbl">JSON 参数</label>
              <UTextarea id="ai-debug-inputs" v-model="aiDebugInputs" :rows="4" :disabled="busy" class="w-full" />
            </template>
          </template>
        </form>
      </template>
      <template #footer>
        <RouterLink v-if="!aiReady" to="/settings" class="text-link">配置 AI 服务</RouterLink>
        <UButton v-bind="btnOut" :disabled="busy" @click="aiOpen = false">取消</UButton>
        <UButton
          type="submit"
          form="revise-workflow-form"
          :disabled="busy || !aiReady || !aiPrompt.trim() || (aiDebug && (!canAiDebug || !aiDebugEntry))"
          :loading="pending === 'revise'"
          >发送草稿给 AI 修改</UButton
        >
      </template>
    </UModal>
    <CopyWorkflowDialog :source="copySource" title="复制并编辑" :disabled="busy" @close="copySource = undefined" />
    <UModal
      :open="Boolean(confirmDialog)"
      :title="confirmDialog?.title"
      :description="confirmDialog?.description"
      @update:open="!$event && resolveConfirm(false)"
    >
      <template #footer>
        <UButton v-bind="btnOut" @click="resolveConfirm(false)">取消</UButton>
        <UButton color="error" @click="resolveConfirm(true)">{{ confirmDialog?.confirmLabel }}</UButton>
      </template>
    </UModal>
  </main>
  <main v-else class="page">
    <h1>流程不存在</h1>
    <RouterLink to="/" class="text-link">返回流程</RouterLink>
  </main>
</template>
