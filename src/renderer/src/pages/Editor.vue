<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, toRaw, useTemplateRef, watch } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, useRouter } from 'vue-router'
import { useToast } from '@nuxt/ui/composables/useToast'
import type { Connection, XYPosition } from '@xyflow/vue'
import {
  busyPolicies,
  changeKey,
  createNode,
  executionEntries,
  inputOf,
  instantiateComponent,
  isEntry,
  isTrigger,
  nodeNames,
  sites,
  validateConnections,
  validateWorkflow,
  workflowSchema,
  type FlowEdge,
  type FlowNode,
  type NodeComponent,
  type Workflow
} from '../../../shared/workflow'
import { builtinWorkflow, builtinWorkflows } from '../../../shared/builtin-workflows'
import {
  copy,
  dateTime,
  desktop,
  errorMessage,
  nodeDragKey,
  nodeDragType,
  useDesktop,
  type LibraryNode
} from '../model'
import { nodeIcons, nodeTones } from '../node-icons'
import FlowCanvas from '../components/FlowCanvas.vue'
import NodeConfig from '../components/NodeConfig.vue'
import RunEntryDialog from '../components/RunEntryDialog.vue'
import RunResultPanel from '../components/RunResultPanel.vue'

const route = useRoute()
const router = useRouter()
const store = useDesktop()
const toast = useToast()
const builtin = computed(() => builtinWorkflow(String(route.params.id)))
const saved = computed(() => builtin.value ?? store.data?.workflows.find((flow) => flow.id === route.params.id))
const draft = ref<Workflow>()
const flowCanvas = useTemplateRef<InstanceType<typeof FlowCanvas>>('flowCanvas')
const selection = ref<{ nodes: string[]; edges: string[] }>({ nodes: [], edges: [] })
const previewType = ref<FlowNode['type']>()
const draggedNode = ref<LibraryNode>()
const pending = ref<'save' | 'enable' | 'disable' | 'run' | 'component' | 'reload' | 'revise' | 'copy'>()
const componentDraft = ref<{ name: string; node: FlowNode }>()
const copyName = ref<string>()
const aiOpen = ref(false)
const aiPrompt = ref('')
const aiReady = computed(() => {
  const settings = store.data?.settings
  return Boolean(settings?.aiUrl && settings.aiModel && settings.hasAiKey)
})
const busy = computed(() => pending.value !== undefined)
const locked = computed(() => busy.value || Boolean(builtin.value))
const nameError = ref('')
const dirty = computed(() =>
  Boolean(draft.value && saved.value && JSON.stringify(draft.value) !== JSON.stringify(saved.value))
)
const node = computed(() =>
  selection.value.nodes.length === 1
    ? draft.value?.nodes.find((node) => node.id === selection.value.nodes[0])
    : undefined
)
const sample = computed(() =>
  node.value?.type === 'ip' ? store.data?.samples[changeKey(String(route.params.id), node.value.id)] : undefined
)
const preview = computed(() => previewType.value && createNode(previewType.value, '', 0, 0))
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
  activeRunTaskId.value ? store.data?.runs.find((item) => item.taskId === activeRunTaskId.value) : undefined
)
const libraryGroups = [
  { label: '触发器', types: ['manual', 'interval', 'fileWatch', 'system'] },
  { label: '输入与输出', types: ['input', 'output'] },
  { label: '逻辑', types: ['condition', 'parallel', 'collect', 'vote', 'delay', 'data', 'extract', 'valueChange'] },
  { label: '操作', types: ['httpPoll', 'http', 'notification', 'fileRead', 'fileWrite', 'llm'] }
] as const
const nodeUses: Partial<Record<FlowNode['type'], string>> = {
  manual: '点击「手动运行」时执行流程。',
  condition: '比较上游字段的值，根据结果走「是」或「否」分支。',
  delay: '等待设定的秒数，再执行下一个节点。',
  data: '设置一个 JSON 值，供下游节点引用。',
  notification: '在 Windows 上显示一条系统通知。'
}

watch(
  saved,
  (current, previous) => {
    if (!current) {
      draft.value = undefined
      return
    }
    if (current.id !== previous?.id) {
      nameError.value = ''
      select('')
      activeRunTaskId.value = undefined
      runPanelOpen.value = false
      runSelected.value = ''
    }
    if (current.id !== previous?.id || !draft.value || JSON.stringify(draft.value) === JSON.stringify(previous)) {
      draft.value = copy(current)
    } else {
      draft.value.enabled = current.enabled
    }
  },
  { immediate: true }
)

function canNavigate(): boolean | Promise<boolean> {
  return (
    !dirty.value ||
    askConfirm({
      title: '未保存的修改',
      description: '当前流程有未保存的修改，离开后修改将丢失，确定离开？',
      confirmLabel: '离开'
    })
  )
}
onBeforeRouteLeave(canNavigate)
onBeforeRouteUpdate(canNavigate)

function handleKeydown(event: KeyboardEvent): void {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 's') return
  event.preventDefault()
  if (!draft.value || locked.value || event.repeat) return
  if (dirty.value) void perform('save')
  else toast.add({ title: '保存成功', color: 'success' })
}
onMounted(() => window.addEventListener('keydown', handleKeydown))
onUnmounted(() => window.removeEventListener('keydown', handleKeydown))

function select(id: string): void {
  previewType.value = undefined
  selection.value = { nodes: id ? [id] : [], edges: [] }
}

function inspect(type: FlowNode['type']): void {
  runPanelOpen.value = false
  select('')
  previewType.value = type
}

function updateSelection(current: typeof selection.value): void {
  selection.value = current
  if (current.nodes.length || current.edges.length) previewType.value = undefined
  if (runPanelOpen.value && current.nodes.length === 1) {
    runSelected.value = current.nodes[0]
  }
}

function canAdd(type: FlowNode['type']): boolean {
  const flow = draft.value
  if (!flow || locked.value || type === 'ip') return false
  if (type === 'input') return !hasEntry.value
  if (isTrigger({ type })) return !inputOf(flow)
  if (type === 'output') return !flow.nodes.some((node) => node.type === type)
  return true
}

function startDrag(event: DragEvent, source: LibraryNode): void {
  const type = typeof source === 'string' ? source : source.config.type
  if (!event.dataTransfer || !canAdd(type)) {
    event.preventDefault()
    return
  }
  draggedNode.value = source
  event.dataTransfer.effectAllowed = 'copy'
  event.dataTransfer.setData(nodeDragType, nodeDragKey(source))
}

function addNode(source: LibraryNode, position?: XYPosition): void {
  const type = typeof source === 'string' ? source : source.config.type
  const flow = draft.value
  if (!flow || !canAdd(type)) return
  const output = flow.nodes.find((item) => item.type === 'output')
  const existing = output ? flow.nodes.filter((item) => item !== output) : flow.nodes
  const index = existing.length
  const addingInput = type === 'input'
  const x =
    position?.x ??
    (addingInput
      ? flow.nodes.reduce((leftmost, item) => Math.min(leftmost, item.x - 235), 0)
      : index
        ? existing.reduce((rightmost, item) => Math.max(rightmost, item.x), -Infinity) + 235
        : 0)
  const y = position?.y ?? (index > 0 && index % 3 === 0 ? 125 : 0)
  if (!position && output && output.x < x + 235) output.x = x + 235
  const id = type + '-' + crypto.randomUUID().slice(0, 8)
  if (addingInput) {
    const incoming = new Set(flow.edges.map(({ to }) => to))
    const entries = flow.nodes.filter((item) => !incoming.has(item.id))
    if (entries.length === 1) flow.edges.push({ id: crypto.randomUUID(), from: id, to: entries[0].id, port: 'next' })
  }
  flow.nodes.push(
    typeof source === 'string' ? createNode(type, id, x, y) : instantiateComponent(toRaw(source), id, x, y)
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
  for (const point of positions) {
    const current = draft.value.nodes.find((item) => item.id === point.id)
    if (current) Object.assign(current, point)
  }
}

function changeNode(updated: FlowNode): void {
  if (!draft.value || locked.value) return
  draft.value.nodes = draft.value.nodes.map((item) => (item.id === updated.id ? updated : item))
}

function openComponentDialog(current: FlowNode): void {
  if (locked.value) return
  componentDraft.value = { name: current.name?.trim() || nodeNames[current.type], node: copy(current) }
}

function closeComponentDialog(): void {
  if (!busy.value) componentDraft.value = undefined
}

function requestCopyBuiltin(): void {
  if (!builtin.value || busy.value) return
  const suffix = ' 副本'
  copyName.value = builtin.value.name.slice(0, 100 - suffix.length).trimEnd() + suffix
}

function closeCopyDialog(): void {
  if (!busy.value) copyName.value = undefined
}

async function confirmCopyBuiltin(): Promise<void> {
  const source = builtin.value
  const name = copyName.value?.trim()
  if (!source || !name || busy.value) return
  pending.value = 'copy'
  try {
    const flow = { ...copy(source), id: crypto.randomUUID(), name, enabled: false }
    await desktop.save(flow)
    copyName.value = undefined
    await store.refresh()
    await router.push({ name: 'editor', params: { id: flow.id } })
  } catch (cause) {
    toast.add({ title: errorMessage(cause), color: 'error' })
  } finally {
    pending.value = undefined
  }
}

async function saveComponent(): Promise<void> {
  const current = componentDraft.value
  if (!current?.name.trim() || busy.value) return
  const { id, x, y, name, ...config } = copy(current.node)
  pending.value = 'component'
  try {
    await desktop.saveComponent({ name: current.name, config })
    componentDraft.value = undefined
    await store.refresh()
  } catch (cause) {
    toast.add({ title: errorMessage(cause), color: 'error' })
  } finally {
    pending.value = undefined
  }
}

function removeSelection({ nodes, edges } = selection.value): void {
  if (!draft.value || locked.value) return
  const removed = new Set(nodes)
  draft.value.nodes = draft.value.nodes.filter((node) => !removed.has(node.id))
  draft.value.edges = draft.value.edges.filter(
    (edge) => !edges.includes(edge.id) && !removed.has(edge.from) && !removed.has(edge.to)
  )
  select('')
}

async function perform(
  action: 'save' | 'enable' | 'disable' | 'run',
  withInputs = false,
  selection?: { flow: Workflow; saved: boolean; entryNodeId: string }
): Promise<void> {
  if (!draft.value || locked.value) return
  const target = action === 'run' ? (selection?.flow ?? runGraph.value) : draft.value
  if (!target || target.id !== draft.value.id) return
  const useSaved = action === 'run' && (selection?.saved ?? runSaved.value)
  if (action === 'run' && !selection && executionEntries(target).length > 1) {
    runChoice.value = { flow: copy(target), saved: useSaved }
    return
  }
  const fields = inputOf(target)?.fields ?? []
  if (action === 'run' && fields.length && !withInputs) {
    previewInputs.value = JSON.stringify(Object.fromEntries(fields.map(({ key }) => [key, null])), null, 2)
    inputDialog.value = true
    return
  }
  if (action !== 'disable' && !useSaved && !target.name.trim()) {
    nameError.value = '请输入流程名称'
    return
  }
  pending.value = action
  const snapshot = copy(target)
  try {
    if (action === 'save' || (action === 'enable' && dirty.value)) {
      await desktop.save(snapshot)
      if (draft.value?.id === snapshot.id) {
        draft.value = workflowSchema.parse({ ...snapshot, enabled: draft.value.enabled })
      }
      await store.refresh()
      if (action === 'save') toast.add({ title: '保存成功', color: 'success' })
    }
    if (action === 'enable' || action === 'disable') {
      await desktop.enable(snapshot.id, action === 'enable')
      await store.refresh()
    }
    if (action === 'run') {
      const { id, name, kind, nodes, edges } = snapshot
      const inputs: unknown = withInputs ? JSON.parse(previewInputs.value) : undefined
      if (withInputs && (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)))
        throw new Error('运行参数需要 JSON 对象')
      const taskId = await desktop.run(
        id,
        useSaved ? undefined : { name, kind, nodes, edges },
        inputs as Record<string, unknown> | undefined,
        selection?.entryNodeId
      )
      inputDialog.value = false
      if (taskId) {
        activeRunTaskId.value = taskId
        runSelected.value = ''
        runPanelOpen.value = true
        previewType.value = undefined
        sampleDrawerOpen.value = false
      }
      await store.refresh()
    }
  } catch (cause) {
    toast.add({ title: errorMessage(cause), color: 'error' })
  } finally {
    pending.value = undefined
  }
}

function runFrom(entryNodeId: string): void {
  const choice = runChoice.value
  if (choice) void perform('run', false, { ...choice, entryNodeId })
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
  pending.value = 'reload'
  try {
    const current = await desktop.getWorkflow(id)
    if (!current) throw new Error('流程不存在')
    await store.refresh()
    if (draft.value?.id !== id) return
    draft.value = copy(current)
    nameError.value = ''
    select('')
  } catch (cause) {
    toast.add({ title: errorMessage(cause), color: 'error' })
  } finally {
    pending.value = undefined
  }
}

async function reviseWorkflow(): Promise<void> {
  const current = draft.value
  if (!current || busy.value || !aiReady.value || !aiPrompt.value.trim()) return
  const { name, nodes, edges } = current
  pending.value = 'revise'
  try {
    const graph = await desktop.revise(aiPrompt.value, copy({ name, nodes, edges }))
    if (draft.value?.id !== current.id) return
    if (
      draft.value !== current &&
      (draft.value.name !== name ||
        JSON.stringify(draft.value.nodes) !== JSON.stringify(nodes) ||
        JSON.stringify(draft.value.edges) !== JSON.stringify(edges))
    ) {
      throw new Error('流程已更新，请重新提交修改要求')
    }
    draft.value = { ...draft.value, ...graph }
    nameError.value = ''
    select('')
    aiOpen.value = false
    aiPrompt.value = ''
  } catch (cause) {
    toast.add({ title: errorMessage(cause), color: 'error' })
  } finally {
    pending.value = undefined
  }
}

const busyPolicyOptions = Object.entries(busyPolicies).map(([value, label]) => ({ value, label }))
const nodeSearch = ref('')
const moreOpen = ref(false)
const sampleDrawerOpen = ref(false)
const inspectorDismissed = ref(false)
const confirmDialog = ref<{
  title: string
  description: string
  confirmLabel: string
  resolve: (ok: boolean) => void
}>()
const hasInspectorTarget = computed(() =>
  Boolean(preview.value || node.value || selection.value.nodes.length > 1 || selection.value.edges.length)
)
const showInspector = computed(
  () => !runPanelOpen.value && !inspectorDismissed.value && (hasInspectorTarget.value || sampleDrawerOpen.value)
)
const filteredLibraryGroups = computed(() => {
  const q = nodeSearch.value.trim().toLowerCase()
  const groups = libraryGroups
  if (!q) return groups
  return groups
    .map((group) => ({
      ...group,
      types: group.types.filter((t) => nodeNames[t].toLowerCase().includes(q) || t.toLowerCase().includes(q))
    }))
    .filter((group) => group.types.length > 0)
})
const componentGroups = computed(() => {
  const candidates = [...builtinWorkflows, ...(store.data?.workflows ?? [])]
  const calls: NodeComponent[] = candidates.flatMap((flow) => {
    const input = inputOf(flow)
    if (flow.id === draft.value?.id || validateWorkflow(flow)) return []
    return [
      {
        id: flow.id,
        name: flow.name,
        config: {
          type: 'call',
          workflowId: flow.id,
          args: Object.fromEntries((input?.fields ?? []).map(({ key }) => [key, 'null']))
        }
      }
    ]
  })
  const components = (store.data?.components ?? []).filter(
    (component) => component.config.type !== 'ip' && component.config.type !== 'call'
  )
  const q = nodeSearch.value.trim().toLowerCase()
  return [
    { label: '组件', items: components },
    { label: '子工作流', items: calls }
  ]
    .map(({ label, items }) => ({
      label,
      items: q
        ? items.filter((c) => c.name.toLowerCase().includes(q) || nodeNames[c.config.type].toLowerCase().includes(q))
        : items
    }))
    .filter(({ items }) => items.length)
})

watch([() => selection.value.nodes.join(','), () => selection.value.edges.join(','), previewType], () => {
  if (hasInspectorTarget.value) {
    inspectorDismissed.value = false
    sampleDrawerOpen.value = false
  }
})

watch(runSelected, (nodeId) => {
  if (!runPanelOpen.value) return
  if (nodeId && draft.value?.nodes.some((item) => item.id === nodeId)) {
    selection.value = { nodes: [nodeId], edges: [] }
  }
})

function askConfirm(options: { title: string; description: string; confirmLabel: string }): Promise<boolean> {
  return new Promise((resolve) => {
    confirmDialog.value = { ...options, resolve }
  })
}

function resolveConfirm(ok: boolean): void {
  const current = confirmDialog.value
  if (!current) return
  confirmDialog.value = undefined
  current.resolve(ok)
}

function toggleSampleDrawer(): void {
  runPanelOpen.value = false
  const next = !(sampleDrawerOpen.value && !inspectorDismissed.value)
  sampleDrawerOpen.value = next
  inspectorDismissed.value = !next
}

function closeInspector(): void {
  inspectorDismissed.value = true
  sampleDrawerOpen.value = false
  previewType.value = undefined
  select('')
}

function closeRunPanel(): void {
  runPanelOpen.value = false
  inspectorDismissed.value = true
}

async function arrangeCanvas(): Promise<void> {
  if (runPanelOpen.value) {
    runPanelOpen.value = false
    await nextTick()
  }
  await flowCanvas.value?.arrangeNodes()
}
</script>

<template>
  <main v-if="draft" class="editor">
    <div class="editor-stage">
      <!-- 左侧固定节点面板 -->
      <aside v-if="!builtin" class="library">
        <div class="library-search">
          <UInput v-model="nodeSearch" size="sm" icon="i-lucide-search" placeholder="搜索节点..." class="full-width" />
        </div>
        <div class="library-scroll">
          <div v-for="group in filteredLibraryGroups" :key="group.label" class="library-group">
            <h3>{{ group.label }}</h3>
            <div
              v-for="kind in group.types"
              :key="kind"
              class="library-item"
              :class="{ chosen: previewType === kind }"
              :data-tone="nodeTones[kind]"
            >
              <button
                type="button"
                class="library-preview"
                :draggable="canAdd(kind)"
                :aria-pressed="previewType === kind"
                @click="inspect(kind)"
                @dragstart="startDrag($event, kind)"
                @dragend="draggedNode = undefined"
              >
                <span class="node-icon"><UIcon :name="nodeIcons[kind]" mode="svg" /></span>{{ nodeNames[kind] }}
              </button>
              <UButton
                class="library-add"
                color="neutral"
                variant="ghost"
                size="xs"
                icon="i-lucide-plus"
                :aria-label="'添加' + nodeNames[kind]"
                :disabled="!canAdd(kind)"
                @click="addNode(kind)"
              />
            </div>
          </div>
          <div v-for="group in componentGroups" :key="group.label" class="library-group">
            <h3>{{ group.label }}</h3>
            <div
              v-for="component in group.items"
              :key="component.id"
              class="library-item"
              :data-tone="nodeTones[component.config.type]"
            >
              <button
                type="button"
                class="library-preview library-component"
                :disabled="!canAdd(component.config.type)"
                :draggable="canAdd(component.config.type)"
                :aria-label="'添加' + group.label + ' ' + component.name"
                @click="addNode(component)"
                @dragstart="startDrag($event, component)"
                @dragend="draggedNode = undefined"
              >
                <span class="node-icon"><UIcon :name="nodeIcons[component.config.type]" mode="svg" /></span>
                <span class="node-titles">
                  <span :title="component.name">{{ component.name }}</span>
                </span>
                <UIcon name="i-lucide-plus" class="library-plus ml-auto shrink-0" />
              </button>
            </div>
          </div>
        </div>
      </aside>

      <!-- 画布主舞台 -->
      <section class="canvas-panel">
        <!-- 左上悬浮胶囊 -->
        <div class="canvas-island canvas-island-left">
          <RouterLink to="/" class="back-link" aria-label="返回流程"><UIcon name="i-lucide-arrow-left" /></RouterLink>
          <div class="editor-name">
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
              @update:model-value="nameError = ''"
            />
            <p v-if="nameError" id="flow-name-error" class="field-error" role="alert">{{ nameError }}</p>
          </div>
          <span v-if="builtin" class="status">内置只读</span>
          <span v-if="dirty" class="dirty-pill" title="有未保存修改">未保存</span>
          <span class="canvas-stat muted">{{ draft.nodes.length }} 节点 · {{ draft.edges.length }} 连线</span>
        </div>

        <!-- 右上悬浮胶囊 -->
        <div v-if="builtin" class="canvas-island canvas-island-right">
          <UButton
            color="primary"
            variant="soft"
            size="sm"
            icon="i-lucide-copy"
            :disabled="busy"
            @click="requestCopyBuiltin"
            >复制并编辑</UButton
          >
        </div>
        <div v-else class="canvas-island canvas-island-right toolbar-island">
          <UButton
            color="primary"
            variant="soft"
            size="sm"
            icon="i-lucide-sparkles"
            :disabled="busy"
            @click="aiOpen = true"
            >AI 修改</UButton
          >
          <UTooltip v-if="sample" text="最近一次检测">
            <UButton
              :color="sampleDrawerOpen && !inspectorDismissed ? 'primary' : 'neutral'"
              :variant="sampleDrawerOpen && !inspectorDismissed ? 'soft' : 'ghost'"
              size="sm"
              icon="i-lucide-history"
              aria-label="最近一次检测"
              @click="toggleSampleDrawer"
            />
          </UTooltip>
          <span class="toolbar-divider" aria-hidden="true" />
          <div v-if="hasTrigger || draft.enabled" class="enable-pill" :class="{ active: draft.enabled }">
            <span class="enable-dot" aria-hidden="true" />
            <label for="flow-enable-switch" class="enable-label">{{ draft.enabled ? '已启用' : '未启用' }}</label>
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
            color="neutral"
            variant="outline"
            size="sm"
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
          <span class="toolbar-divider" aria-hidden="true" />
          <UPopover v-model:open="moreOpen" :content="{ align: 'end', sideOffset: 8 }">
            <UButton
              color="neutral"
              variant="ghost"
              size="sm"
              icon="i-lucide-ellipsis-vertical"
              aria-label="流程选项"
              title="流程选项"
            />
            <template #content>
              <div class="more-popover">
                <div class="more-field">
                  <label>流程忙碌策略</label>
                  <USelect
                    class="full-width"
                    size="sm"
                    aria-label="流程忙碌策略"
                    :model-value="draft.busyPolicy ?? 'skip'"
                    :items="busyPolicyOptions"
                    :disabled="busy"
                    @update:model-value="draft.busyPolicy = $event as Workflow['busyPolicy']"
                  />
                </div>
                <UButton
                  color="neutral"
                  variant="ghost"
                  size="sm"
                  icon="i-lucide-history"
                  class="full-width justify-start"
                  :to="{ name: 'runs', query: { flow: draft.id } }"
                  @click="moreOpen = false"
                  >运行记录</UButton
                >
                <UButton
                  color="neutral"
                  variant="ghost"
                  size="sm"
                  icon="i-lucide-refresh-cw"
                  class="full-width justify-start"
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

        <div v-if="!builtin && selection.nodes.length > 1" class="canvas-selection-bar">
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
          :allow-save-component="!locked"
          :allow-arrange="!builtin"
          @update:selection="updateSelection"
          @connect="connect"
          @move="move"
          @drop-node="addNode"
          @pane-click="
            previewType = undefined;
            sampleDrawerOpen = false
          "
          @remove-selection="removeSelection"
          @save-component="openComponentDialog"
          @arrange="arrangeCanvas"
        />
      </section>

      <!-- 右侧运行结果或配置侧栏（与运行记录共用面板组件） -->
      <RunResultPanel
        v-if="runPanelOpen"
        v-model:selected="runSelected"
        :run="activeRun"
        closable
        show-status
        @close="closeRunPanel"
      />
      <aside v-else-if="showInspector" class="inspector">
        <div class="panel-title">
          <UIcon name="i-lucide-sliders-horizontal" />
          <span>{{ sampleDrawerOpen && !hasInspectorTarget ? '最近一次检测' : '节点配置' }}</span>
          <UButton
            class="ml-auto"
            color="neutral"
            variant="ghost"
            size="xs"
            icon="i-lucide-x"
            aria-label="关闭配置面板"
            @click="closeInspector"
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
                @click="addNode(preview.type)"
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
                @click="removeSelection()"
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
                @update:model-value="changeNode({ ...node, name: String($event) || undefined })"
              />
            </div>
            <NodeConfig :key="node.id" :node="node" :graph="draft" :readonly="locked" @change="changeNode" />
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
                @click="removeSelection()"
              />
            </div>
          </div>
          <div v-if="sample" class="inspector-content sample" data-testid="latest-ip">
            <div class="section-row">
              <h2>最近一次检测</h2>
              <span class="muted">{{ dateTime(sample.checkedAt) }}</span>
            </div>
            <dl class="sample-metrics">
              <div>
                <dt>现在的 IP</dt>
                <dd>{{ sample.winnerIp ?? '未确定' }}</dd>
              </div>
              <div>
                <dt>之前的 IP</dt>
                <dd>{{ sample.previousIp ?? '—' }}</dd>
              </div>
              <div>
                <dt>不同 IP 数量</dt>
                <dd>{{ sample.distinctIpCount }}</dd>
              </div>
            </dl>
            <div v-for="result in sample.results" :key="result.id" class="sample-row">
              <span>{{ sites[result.id].name }}</span>
              <code v-if="result.ip">{{ result.ip }}</code>
              <button
                v-else
                type="button"
                class="error-text"
                :aria-label="'查看 ' + sites[result.id].name + ' 的错误'"
                @click="toast.add({ title: result.error, color: 'error' })"
              >
                查看错误
              </button>
            </div>
          </div>
        </div>
      </aside>
    </div>
    <RunEntryDialog :graph="runChoice?.flow" @select="runFrom" @close="runChoice = undefined" />
    <UModal v-model:open="inputDialog" title="运行参数">
      <template #body>
        <label for="preview-inputs">JSON 参数</label>
        <UTextarea id="preview-inputs" v-model="previewInputs" :rows="6" class="full-width" />
      </template>
      <template #footer>
        <UButton :loading="pending === 'run'" @click="perform('run', true)">运行</UButton>
      </template>
    </UModal>
    <UModal
      :open="aiOpen"
      title="AI 修改流程"
      :close="!busy"
      :dismissible="!busy"
      @update:open="!busy && (aiOpen = $event)"
    >
      <template #body>
        <form id="revise-workflow-form" class="fields" @submit.prevent="reviseWorkflow">
          <label for="revise-workflow-prompt">修改要求</label>
          <UTextarea
            id="revise-workflow-prompt"
            v-model="aiPrompt"
            :rows="4"
            :maxlength="8000"
            :disabled="busy"
            class="full-width"
          />
        </form>
      </template>
      <template #footer>
        <RouterLink v-if="!aiReady" to="/settings" class="text-link">配置 AI 服务</RouterLink>
        <UButton color="neutral" variant="outline" :disabled="busy" @click="aiOpen = false">取消</UButton>
        <UButton
          type="submit"
          form="revise-workflow-form"
          :disabled="busy || !aiReady || !aiPrompt.trim()"
          :loading="pending === 'revise'"
          >发送草稿给 AI 修改</UButton
        >
      </template>
    </UModal>
    <UModal
      :open="Boolean(componentDraft)"
      title="另存为组件"
      :close="!busy"
      :dismissible="!busy"
      @update:open="!$event && closeComponentDialog()"
    >
      <template #body>
        <form v-if="componentDraft" id="component-form" class="fields" @submit.prevent="saveComponent">
          <label for="component-name">组件名称</label>
          <UInput
            id="component-name"
            v-model="componentDraft.name"
            :maxlength="100"
            :disabled="busy"
            class="full-width"
          />
        </form>
      </template>
      <template #footer>
        <UButton color="neutral" variant="outline" :disabled="busy" @click="closeComponentDialog">取消</UButton>
        <UButton
          type="submit"
          form="component-form"
          :disabled="!componentDraft?.name.trim() || busy"
          :loading="pending === 'component'"
          >保存组件</UButton
        >
      </template>
    </UModal>
    <UModal
      :open="copyName !== undefined"
      title="复制并编辑"
      :close="!busy"
      :dismissible="!busy"
      @update:open="!$event && closeCopyDialog()"
    >
      <template #body>
        <form id="copy-builtin-form" class="fields" @submit.prevent="confirmCopyBuiltin">
          <label for="copy-builtin-name">新流程名称</label>
          <UInput
            id="copy-builtin-name"
            v-model="copyName"
            :maxlength="100"
            :disabled="busy"
            autofocus
            class="full-width"
          />
        </form>
      </template>
      <template #footer>
        <UButton color="neutral" variant="outline" :disabled="busy" @click="closeCopyDialog">取消</UButton>
        <UButton
          type="submit"
          form="copy-builtin-form"
          :disabled="busy || !copyName?.trim()"
          :loading="pending === 'copy'"
          >复制</UButton
        >
      </template>
    </UModal>
    <UModal
      :open="Boolean(confirmDialog)"
      :title="confirmDialog?.title"
      :description="confirmDialog?.description"
      @update:open="!$event && resolveConfirm(false)"
    >
      <template #footer>
        <UButton color="neutral" variant="outline" @click="resolveConfirm(false)">取消</UButton>
        <UButton color="error" @click="resolveConfirm(true)">{{ confirmDialog?.confirmLabel }}</UButton>
      </template>
    </UModal>
  </main>
  <main v-else class="page">
    <h1>流程不存在</h1>
    <RouterLink to="/" class="text-link">返回流程</RouterLink>
  </main>
</template>

<style scoped>
.toolbar-island {
  gap: 6px;
  padding: 5px 8px;
}
.toolbar-divider {
  width: 1px;
  height: 18px;
  background: var(--line);
  flex: none;
  margin: 0 2px;
}
.enable-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 7px 3px 9px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--ui-bg-muted);
  color: var(--ui-text-toned);
  transition:
    background 0.15s,
    border-color 0.15s,
    color 0.15s;
}
.enable-pill.active {
  background: var(--success-bg);
  border-color: var(--success-border);
  color: var(--success);
}
.enable-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--dim);
  flex: none;
  transition: background 0.15s;
}
.enable-pill.active .enable-dot {
  background: var(--success);
}
.enable-label {
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
}
</style>
