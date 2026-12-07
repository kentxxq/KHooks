<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import type { ContextMenuItem } from '@nuxt/ui'
import {
  Background,
  ControlButton,
  Controls,
  SelectionMode,
  SimpleBezierEdge,
  SmoothStepEdge,
  VueFlow,
  type Connection,
  type Edge,
  type Node,
  type VueFlowInstance,
  type XYPosition
} from '@xyflow/vue'
import type { Run } from '../../../shared/ipc'
import {
  analyzeParallelScopes,
  executionEntries,
  validateConnections,
  type FlowNode,
  type Graph
} from '../../../shared/workflow'
import FlowCard from './FlowCard.vue'
import { arrangeWorkflow, type NodeGeometry } from '../flow-layout'
import { nodeDragKey, nodeDragType, useDesktop, type LibraryNode } from '../model'

type CanvasSelection = { nodes: string[]; edges: string[] }
const selection = defineModel<CanvasSelection>('selection', { required: true })
const props = defineProps<{
  graph: Graph
  readonly?: boolean
  run?: Run
  draggedNode?: LibraryNode
  allowArrange?: boolean
}>()
const emit = defineEmits<{
  connect: [connection: Connection]
  move: [positions: { id: string; x: number; y: number }[]]
  dropNode: [source: LibraryNode, position: XYPosition]
  paneClick: []
  removeSelection: [selection: CanvasSelection]
  arrange: []
}>()

const store = useDesktop()
const flowInstance = shallowRef<VueFlowInstance>()
const fitOptions = { padding: 0.22, maxZoom: 1 }
const canArrange = computed(() => props.graph.nodes.length > 0 && !validateConnections(props.graph))
const boxSelectionEnabled = ref(false)
const boxSelecting = computed(() => !props.readonly && boxSelectionEnabled.value)
const menuOpen = ref(false)
const contextSelection = shallowRef<CanvasSelection>()
const menuItems = computed<ContextMenuItem[]>(() => {
  const t = contextSelection.value
  return !props.readonly && t && (t.nodes.length || t.edges.length)
    ? [{ label: '删除所选', icon: 'i-lucide-trash-2', color: 'error', onSelect: () => emit('removeSelection', t) }]
    : []
})
const parallelScopes = computed(() => analyzeParallelScopes(props.graph))
const entryIds = computed(() => {
  if (!props.run) return new Set(executionEntries(props.graph).map(({ id }) => id))
  const entry = props.run.entryNodeId ?? props.run.steps[0]?.nodeId
  const fallback = executionEntries(props.graph)
  return new Set(entry ? [entry] : fallback.length === 1 ? [fallback[0].id] : [])
})
type CanvasNode = Node<{ node: FlowNode; start: boolean; inLoop: boolean; active: boolean; failed: boolean }>
const nodes = shallowRef<CanvasNode[]>([])
const edges = shallowRef<Edge[]>([])

watch(
  [() => props.graph, () => props.run, entryIds, parallelScopes],
  () => {
    const prevMeasured = new Map(nodes.value.map((n) => [n.id, n.measured]))
    nodes.value = props.graph.nodes.map((node) => {
      const step = props.run?.steps.find((item) => item.nodeId === node.id)
      return {
        id: node.id,
        type: 'card',
        position: { x: node.x, y: node.y },
        measured: prevMeasured.get(node.id),
        selected: selection.value.nodes.includes(node.id),
        data: {
          node,
          start: entryIds.value.has(node.id),
          inLoop: parallelScopes.value.bodyOf.has(node.id),
          active: Boolean(step),
          failed: Boolean(step?.error)
        }
      }
    })
    edges.value = props.graph.edges.map((e) => ({
      id: e.id,
      source: e.from,
      target: e.to,
      sourceHandle: e.port,
      targetHandle: 'in',
      class: props.run?.edges.includes(e.id) ? 'execution-edge' : '',
      type: 'workflow-line',
      selected: selection.value.edges.includes(e.id)
    }))
  },
  { immediate: true, deep: true }
)

const syncSelected = <T extends { id: string; selected?: boolean }>(items: T[], ids: string[]) =>
  items.every((i) => Boolean(i.selected) === ids.includes(i.id))
    ? items
    : items.map((i) => ({ ...i, selected: ids.includes(i.id) }))
watch(selection, (cur) => {
  nodes.value = syncSelected(nodes.value, cur.nodes)
  edges.value = syncSelected(edges.value, cur.edges)
})

function selectForContextMenu(kind: keyof CanvasSelection, id: string) {
  if (props.readonly) return
  if (selection.value[kind].includes(id)) return void (contextSelection.value = selection.value)
  contextSelection.value = selection.value = { nodes: [], edges: [], [kind]: [id] }
}

async function arrangeNodes() {
  const instance = flowInstance.value
  if (!instance || props.readonly || props.run || !canArrange.value) return
  const measurements = new Map<string, NodeGeometry>()
  for (const { id } of props.graph.nodes) {
    const node = instance.getInternalNode(id)
    const { width, height } = node?.measured ?? {}
    if (!width || !height) continue
    const bounds = node!.internals.handleBounds
    const input = bounds?.target?.find((h) => h.id === 'in')
    measurements.set(id, {
      width,
      height,
      inputY: input && input.y + input.height / 2,
      outputY: Object.fromEntries((bounds?.source ?? []).flatMap((h) => (h.id ? [[h.id, h.y + h.height / 2]] : [])))
    })
  }
  emit('move', arrangeWorkflow(props.graph, measurements))
  await nextTick()
  await instance.fitView(fitOptions)
}
defineExpose({ canArrange, arrangeNodes })

function allowDrop(event: DragEvent) {
  const t = event.dataTransfer
  if (props.readonly || !props.draggedNode || !t?.types.includes(nodeDragType)) return
  event.preventDefault()
  t.dropEffect = 'copy'
}
let placingNode = false
async function dropNode(event: DragEvent) {
  const source = props.draggedNode
  if (
    props.readonly ||
    !source ||
    !flowInstance.value ||
    event.dataTransfer?.getData(nodeDragType) !== nodeDragKey(source)
  )
    return
  event.preventDefault()
  placingNode = true
  emit('dropNode', source, flowInstance.value.screenToFlowPosition({ x: event.clientX, y: event.clientY }))
  await nextTick()
  placingNode = false
}
watch(
  () => nodes.value.length,
  async () => {
    if (placingNode) return
    await nextTick()
    void flowInstance.value?.fitView(fitOptions)
  }
)
const tipCfg = { side: 'top' as const, sideOffset: 6 }
</script>

<template>
  <UContextMenu
    :open="menuOpen && menuItems.length > 0"
    :items="menuItems"
    :disabled="readonly"
    @update:open="
      menuOpen = $event && menuItems.length > 0;
      if (!menuOpen) contextSelection = undefined
    "
  >
    <div
      class="canvas flex-1 min-h-0 relative overflow-hidden"
      :class="{ 'canvas-box-selection': boxSelecting }"
      @contextmenu.capture="
        menuOpen = false;
        contextSelection = undefined
      "
      @dragover="allowDrop"
      @drop="dropNode"
    >
      <VueFlow
        v-model:nodes="nodes"
        v-model:edges="edges"
        class="!absolute inset-0"
        :force-color-mode="store.data?.settings.theme"
        :nodes-draggable="!readonly"
        :nodes-connectable="!readonly"
        :selection-on-drag="boxSelecting"
        :selection-mode="SelectionMode.Partial"
        :selection-key-code="null"
        :pan-activation-key-code="null"
        :pan-on-drag="readonly ? true : boxSelecting ? [1, 2] : [0, 1, 2]"
        :edges-reconnectable="false"
        :delete-key-code="null"
        :min-zoom="0.2"
        :max-zoom="2"
        :fit-view="graph.nodes.length > 0"
        :fit-view-options="fitOptions"
        @init="flowInstance = $event"
        @connect="emit('connect', $event)"
        @selection-change="
          selection = { nodes: $event.nodes.map((n: Node) => n.id), edges: $event.edges.map((e: Edge) => e.id) }
        "
        @node-context-menu="selectForContextMenu('nodes', $event.node.id)"
        @edge-context-menu="selectForContextMenu('edges', $event.edge.id)"
        @selection-context-menu="contextSelection = selection"
        @pane-click="emit('paneClick')"
        @node-drag-stop="
          emit(
            'move',
            $event.nodes.map((n: Node) => ({ id: n.id, x: n.position.x, y: n.position.y }))
          )
        "
      >
        <template #node-card="p"><FlowCard :data="p.data" :selected="p.selected" /></template>
        <template #edge-workflow-line="edge">
          <SimpleBezierEdge v-if="edge.sourceX <= edge.targetX" v-bind="edge" />
          <SmoothStepEdge v-else v-bind="edge" />
        </template>
        <Background :gap="22" :size="1.2" />
        <Controls position="bottom-left" :show-interactive="false" :fit-view-options="fitOptions">
          <UTooltip v-if="allowArrange" text="美化布局" :content="tipCfg">
            <ControlButton label="美化布局" :disabled="readonly || !canArrange" @click="emit('arrange')"
              ><UIcon name="i-lucide-layout-list" mode="svg"
            /></ControlButton>
          </UTooltip>
          <span v-if="!readonly" class="w-px h-4 bg-[var(--line)] mx-[3px] flex-none" aria-hidden="true" />
          <UTooltip v-if="!readonly" text="框选模式" :content="tipCfg">
            <ControlButton
              label="框选模式"
              :aria-pressed="boxSelecting"
              @click="boxSelectionEnabled = !boxSelectionEnabled"
              ><UIcon name="i-lucide-square-dashed-mouse-pointer" mode="svg"
            /></ControlButton>
          </UTooltip>
        </Controls>
      </VueFlow>
      <div
        v-if="!graph.nodes.length"
        class="absolute inset-0 grid place-content-center justify-items-center gap-[11px] pointer-events-none dim"
      >
        <span class="empty-icon"><UIcon name="i-lucide-workflow" /></span>从左侧添加触发器
      </div>
    </div>
  </UContextMenu>
</template>
