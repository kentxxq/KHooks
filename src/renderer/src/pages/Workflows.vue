<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useToast } from '@nuxt/ui/composables/useToast'
import { btnGhost, btnOut, btnOutline, desktop, errorMessage, runTask, useDesktop } from '../model'
import { nodeIcons, nodeTones } from '../node-icons'
import { executionEntries, inputOf, isTrigger, validateWorkflow, type Workflow } from '../../../shared/workflow'
import { builtinWorkflows } from '../../../shared/builtin-workflows'
import CopyWorkflowDialog from '../components/CopyWorkflowDialog.vue'
import RunEntryDialog from '../components/RunEntryDialog.vue'
import RunResultPanel from '../components/RunResultPanel.vue'

const store = useDesktop()
const toast = useToast()
const router = useRouter()
const prompt = ref('')
const aiOpen = ref(false)
const action = ref<'new' | 'generate' | 'remove'>()
const toggling = ref<string>()
const running = reactive(new Set<string>())
const pending = computed(() => action.value !== undefined || toggling.value !== undefined)
const deletion = ref<{ id: string; name: string }>()
const copySource = ref<Workflow>()
const runChoice = ref<Workflow>()
const activeRunTask = ref<{ taskId: string; name: string }>()
const runSelected = ref('')
const activeRun = computed(() =>
  activeRunTask.value ? store.data?.runs.find((i) => i.taskId === activeRunTask.value?.taskId) : undefined
)

async function run(flow: Workflow, entryNodeId?: string): Promise<void> {
  if (pending.value || running.has(flow.id) || validateWorkflow(flow)) return
  if (!entryNodeId && executionEntries(flow).length > 1) return void (runChoice.value = flow)
  running.add(flow.id)
  try {
    const taskId = await desktop.run(flow.id, undefined, undefined, entryNodeId)
    if (taskId) {
      activeRunTask.value = { taskId, name: flow.name }
      runSelected.value = ''
    }
    await store.refresh()
  } catch (cause) {
    toast.add({ title: errorMessage(cause), color: 'error' })
  } finally {
    running.delete(flow.id)
  }
}

const toggleEnabled = (flow: Workflow, invalid: boolean) => {
  if (!pending.value && !running.has(flow.id) && (flow.enabled || !invalid))
    void runTask(toggling, flow.id, () => desktop.enable(flow.id, !flow.enabled).then(() => store.refresh()), toast)
}
const confirmDeletion = () =>
  deletion.value &&
  !pending.value &&
  runTask(
    action,
    'remove',
    async () => {
      await desktop.remove(deletion.value!.id)
      deletion.value = undefined
      await store.refresh()
    },
    toast
  )
const create = (ai = false) =>
  !pending.value &&
  runTask(
    action,
    ai ? 'generate' : 'new',
    async () => {
      const flow = ai
        ? await desktop.generate(prompt.value)
        : { id: crypto.randomUUID(), name: '未命名流程', nodes: [], edges: [], enabled: false }
      if (!ai) await desktop.save(flow)
      await store.refresh()
      await router.push({ name: 'editor', params: { id: flow.id } })
    },
    toast
  )

const flowSearch = ref('')
const flowSections = computed(() => {
  const q = flowSearch.value.trim().toLowerCase()
  return [
    { id: 'owned-workflows', name: '自有流程', builtin: false, list: store.data?.workflows ?? [] },
    { id: 'builtin-workflows', name: '系统内置', builtin: true, list: builtinWorkflows }
  ].map(({ list, ...sec }) => ({
    ...sec,
    count: list.length,
    items: list
      .filter((f) => f.name.toLowerCase().includes(q))
      .map((flow) => ({
        flow,
        triggers: flow.nodes.filter(isTrigger),
        error: validateWorkflow(flow)
      }))
  }))
})
</script>

<template>
  <main class="page">
    <div class="row-between mb-[22px] gap-4">
      <h1>流程</h1>
      <div class="row">
        <UInput v-model="flowSearch" size="sm" icon="i-lucide-search" placeholder="筛选流程..." class="w-[210px]" />
        <UButton v-bind="btnOut" icon="i-lucide-sparkles" :disabled="pending" @click="aiOpen = !aiOpen"
          >AI 生成</UButton
        >
        <UButton icon="i-lucide-plus" :loading="action === 'new'" :disabled="pending" @click="create()"
          >新建流程</UButton
        >
      </div>
    </div>

    <div v-if="aiOpen" class="surface stack gap-[11px] p-5 mb-[18px]">
      <div class="row font-bold text-base">
        <UIcon name="i-lucide-sparkles" class="text-[var(--accent)]" /> AI 生成流程
      </div>
      <label for="prompt">流程需求</label>
      <UTextarea id="prompt" v-model="prompt" :rows="4" :maxlength="8000" class="w-full" />
      <div class="row">
        <UButton :loading="action === 'generate'" :disabled="pending || !prompt.trim()" @click="create(true)"
          >生成草稿</UButton
        >
        <RouterLink v-if="!store.data?.settings.hasAiKey" to="/settings" class="text-link">配置 AI 服务</RouterLink>
      </div>
    </div>

    <section
      v-for="sec in flowSections"
      :key="sec.id"
      class="grid grid-cols-[repeat(auto-fill,minmax(290px,1fr))] gap-4 [&+&]:mt-7"
      :aria-labelledby="sec.id"
    >
      <h2 :id="sec.id" class="col-span-full flex items-baseline gap-2">
        {{ sec.name }} <span class="dim text-[13px] font-normal">{{ sec.count }} 条</span>
      </h2>
      <article v-for="{ flow, triggers, error } in sec.items" :key="flow.id" class="card-flow">
        <RouterLink :to="{ name: 'editor', params: { id: flow.id } }" class="flex-1 p-4 flex flex-col gap-2.5">
          <div class="row-between">
            <span class="node-icon" :data-tone="triggers.length === 1 ? nodeTones[triggers[0].type] : undefined"
              ><UIcon :name="triggers.length === 1 ? nodeIcons[triggers[0].type] : 'i-lucide-workflow'" mode="svg"
            /></span>
            <div class="row">
              <span v-if="sec.builtin" class="status">内置只读</span>
              <span v-if="error" class="status danger" :title="error">配置无效</span>
              <span v-if="triggers.length" class="status" :class="{ online: flow.enabled }">{{
                flow.enabled ? '运行中' : '已停用'
              }}</span>
            </div>
          </div>
          <h3 class="text-[15px] font-[650] truncate" :title="flow.name">{{ flow.name }}</h3>
          <div class="flex items-center gap-1.5 text-xs dim">
            <template v-if="triggers.length"><span>{{ triggers.length }} 个触发器</span><span>·</span></template>
            <span>{{ flow.nodes.length }} 个节点</span>
          </div>
        </RouterLink>
        <div class="flow-foot">
          <UButton
            v-if="!sec.builtin && !inputOf(flow)?.fields.length"
            v-bind="btnOutline"
            icon="i-lucide-play"
            :aria-label="'手动运行流程 ' + flow.name"
            :loading="running.has(flow.id)"
            :disabled="pending || running.has(flow.id) || Boolean(error)"
            @click="run(flow)"
            >运行</UButton
          >
          <UButton
            v-if="!sec.builtin && triggers.length"
            :color="flow.enabled ? 'success' : 'neutral'"
            variant="soft"
            size="xs"
            :icon="flow.enabled ? 'i-lucide-pause' : 'i-lucide-power'"
            :aria-label="(flow.enabled ? '停用流程 ' : '启用流程 ') + flow.name"
            :disabled="pending || running.has(flow.id) || (!flow.enabled && Boolean(error))"
            :loading="toggling === flow.id"
            @click="toggleEnabled(flow, Boolean(error))"
            >{{ flow.enabled ? '停用' : '启用' }}</UButton
          >
          <div class="ml-auto row">
            <UButton
              v-bind="btnGhost"
              icon="i-lucide-copy"
              :aria-label="'复制流程 ' + flow.name"
              title="复制流程"
              :disabled="pending"
              @click="!pending && (copySource = flow)"
            >
              <template v-if="sec.builtin">复制</template>
            </UButton>
            <UButton
              v-if="!sec.builtin"
              color="error"
              variant="ghost"
              size="xs"
              icon="i-lucide-trash-2"
              :aria-label="'删除流程 ' + flow.name"
              :title="flow.enabled ? '请先停用流程' : '删除流程'"
              :disabled="pending || flow.enabled || running.has(flow.id)"
              @click="
                !pending && !flow.enabled && !running.has(flow.id) && (deletion = { id: flow.id, name: flow.name })
              "
            />
          </div>
        </div>
      </article>
      <p v-if="!sec.items.length" class="col-span-full dim">
        {{ flowSearch.trim() ? '没有匹配的流程' : '暂无' + sec.name }}
      </p>
    </section>

    <RunResultPanel
      v-if="activeRunTask"
      v-model:selected="runSelected"
      class="!fixed !top-16 !right-3 !bottom-3.5 !z-30"
      :run="activeRun"
      :title="activeRun?.name ?? activeRunTask.name"
      closable
      show-status
      @close="activeRunTask = undefined"
    />
    <RunEntryDialog :graph="runChoice" @select="runChoice && run(runChoice, $event)" @close="runChoice = undefined" />
    <CopyWorkflowDialog :source="copySource" :disabled="pending" @close="copySource = undefined" />
    <UModal
      :open="Boolean(deletion)"
      :close="!pending"
      :dismissible="!pending"
      title="删除流程"
      :description="deletion ? `删除「${deletion.name}」后无法恢复。` : undefined"
      @update:open="!$event && !pending && (deletion = undefined)"
    >
      <template #footer>
        <UButton v-bind="btnOut" :disabled="pending" @click="!pending && (deletion = undefined)">取消</UButton>
        <UButton color="error" :loading="action === 'remove'" @click="confirmDeletion">确认删除</UButton>
      </template>
    </UModal>
  </main>
</template>
