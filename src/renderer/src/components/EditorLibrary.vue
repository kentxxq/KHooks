<script setup lang="ts">
import { computed, ref } from 'vue'
import { inputOf, nodeNames, validateWorkflow, type FlowNode } from '../../../shared/workflow'
import { allWorkflows, useDesktop, type LibraryNode, type SubWorkflowEntry } from '../model'
import { nodeIcons, nodeTones } from '../node-icons'

const props = defineProps<{
  draftId?: string
  previewType?: FlowNode['type']
  canAdd: (type: FlowNode['type']) => boolean
}>()
const emit = defineEmits<{
  inspect: [type: FlowNode['type']]
  add: [source: LibraryNode]
  dragStart: [event: DragEvent, source: LibraryNode]
  dragEnd: []
}>()

const store = useDesktop()
const nodeSearch = ref('')
const libraryGroups = [
  { label: '触发器', types: ['manual', 'interval', 'fileWatch', 'system'] },
  { label: '输入与输出', types: ['input', 'output'] },
  { label: '逻辑', types: ['condition', 'parallel', 'collect', 'vote', 'delay', 'data', 'extract', 'valueChange'] },
  { label: '操作', types: ['httpPoll', 'http', 'notification', 'fileRead', 'fileWrite', 'fileCopy', 'llm'] }
] as const

const filteredLibraryGroups = computed(() => {
  const q = nodeSearch.value.trim().toLowerCase()
  if (!q) return libraryGroups
  return libraryGroups
    .map((group) => ({
      ...group,
      types: group.types.filter((t) => nodeNames[t].toLowerCase().includes(q) || t.toLowerCase().includes(q))
    }))
    .filter((group) => group.types.length > 0)
})

const subWorkflows = computed<SubWorkflowEntry[]>(() => {
  const calls: SubWorkflowEntry[] = allWorkflows(store.data?.workflows).flatMap((flow) => {
    const input = inputOf(flow)
    if (flow.id === props.draftId || validateWorkflow(flow)) return []
    return [
      {
        id: flow.id,
        name: flow.name,
        args: Object.fromEntries((input?.fields ?? []).map(({ key }) => [key, 'null']))
      }
    ]
  })
  const q = nodeSearch.value.trim().toLowerCase()
  if (!q) return calls
  return calls.filter((item) => item.name.toLowerCase().includes(q) || nodeNames.call.toLowerCase().includes(q))
})
</script>

<template>
  <aside class="library">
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
            @click="emit('inspect', kind)"
            @dragstart="emit('dragStart', $event, kind)"
            @dragend="emit('dragEnd')"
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
            @click="emit('add', kind)"
          />
        </div>
      </div>
      <div v-if="subWorkflows.length" class="library-group">
        <h3>子工作流</h3>
        <div v-for="item in subWorkflows" :key="item.id" class="library-item" :data-tone="nodeTones.call">
          <button
            type="button"
            class="library-preview library-component"
            :disabled="!canAdd('call')"
            :draggable="canAdd('call')"
            :aria-label="'添加子工作流 ' + item.name"
            @click="emit('add', item)"
            @dragstart="emit('dragStart', $event, item)"
            @dragend="emit('dragEnd')"
          >
            <span class="node-icon"><UIcon :name="nodeIcons.call" mode="svg" /></span>
            <span class="node-titles">
              <span :title="item.name">{{ item.name }}</span>
            </span>
            <UIcon name="i-lucide-plus" class="library-plus ml-auto shrink-0" />
          </button>
        </div>
      </div>
    </div>
  </aside>
</template>
