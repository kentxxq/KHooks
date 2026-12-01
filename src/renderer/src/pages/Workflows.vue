<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useToast } from '@nuxt/ui/composables/useToast'
import { copy, desktop, errorMessage, useDesktop } from '../model'
import { nodeIcons, nodeTones } from '../node-icons'
import { executionEntries, inputOf, isTrigger, validateWorkflow } from '../../../shared/workflow'
import { builtinWorkflows } from '../../../shared/builtin-workflows'
import type { Workflow } from '../../../shared/workflow'
import RunEntryDialog from '../components/RunEntryDialog.vue'
import RunResultPanel from '../components/RunResultPanel.vue'

const store = useDesktop()
const toast = useToast()
const router = useRouter()
const prompt = ref('')
const aiOpen = ref(false)
const action = ref<'new' | 'generate' | 'remove' | 'copy'>()
const toggling = ref<string>()
const running = reactive(new Set<string>())
const pending = computed(() => action.value !== undefined || toggling.value !== undefined)
const deletion = ref<{ id: string; name: string }>()
const copyDraft = ref<{ source: Workflow; name: string }>()

const runChoice = ref<Workflow>()
const activeRunTask = ref<{ taskId: string; name: string }>()
const runSelected = ref('')
const activeRun = computed(() =>
  activeRunTask.value ? store.data?.runs.find((item) => item.taskId === activeRunTask.value?.taskId) : undefined
)
const triggers = (flow: Workflow) => flow.nodes.filter(isTrigger)
const validationErrors = computed(() => {
  const workflows = store.data?.workflows ?? []
  return new Map(workflows.map((flow) => [flow.id, validateWorkflow(flow)]))
})

async function run(flow: Workflow, entryNodeId?: string): Promise<void> {
  if (pending.value || running.has(flow.id) || validationErrors.value.get(flow.id)) return
  if (!entryNodeId && executionEntries(flow).length > 1) {
    runChoice.value = flow
    return
  }
  const { id } = flow
  running.add(id)
  try {
    const taskId = await desktop.run(id, undefined, undefined, entryNodeId)
    if (taskId) {
      activeRunTask.value = { taskId, name: flow.name }
      runSelected.value = ''
    }
    await store.refresh()
  } catch (cause) {
    toast.add({ title: errorMessage(cause), color: 'error' })
  } finally {
    running.delete(id)
  }
}

function runFrom(entryNodeId: string): void {
  if (runChoice.value) void run(runChoice.value, entryNodeId)
}

async function toggleEnabled(flow: Workflow): Promise<void> {
  if (pending.value || running.has(flow.id) || (!flow.enabled && validationErrors.value.get(flow.id))) return
  toggling.value = flow.id
  try {
    await desktop.enable(flow.id, !flow.enabled)
    await store.refresh()
  } catch (cause) {
    toast.add({ title: errorMessage(cause), color: 'error' })
  } finally {
    toggling.value = undefined
  }
}

function requestDeletion(flow: Workflow): void {
  if (pending.value || flow.enabled || running.has(flow.id)) return
  deletion.value = { id: flow.id, name: flow.name }
}

function closeDeletion(): void {
  if (!pending.value) deletion.value = undefined
}

async function confirmDeletion(): Promise<void> {
  const current = deletion.value
  if (pending.value || !current) return
  action.value = 'remove'
  try {
    await desktop.remove(current.id)
    deletion.value = undefined
    await store.refresh()
  } catch (cause) {
    toast.add({ title: errorMessage(cause), color: 'error' })
  } finally {
    action.value = undefined
  }
}

async function create(ai = false): Promise<void> {
  if (pending.value) return
  action.value = ai ? 'generate' : 'new'
  try {
    const flow = ai
      ? await desktop.generate(prompt.value)
      : {
          id: crypto.randomUUID(),
          name: '未命名流程',
          nodes: [],
          edges: [],
          enabled: false
        }
    if (!ai) await desktop.save(flow)
    await store.refresh()
    await router.push({ name: 'editor', params: { id: flow.id } })
  } catch (cause) {
    toast.add({ title: errorMessage(cause), color: 'error' })
  } finally {
    action.value = undefined
  }
}

function requestCopy(source: Workflow): void {
  if (pending.value) return
  const suffix = ' 副本'
  copyDraft.value = { source, name: source.name.slice(0, 100 - suffix.length).trimEnd() + suffix }
}

function closeCopyDialog(): void {
  if (!pending.value) copyDraft.value = undefined
}

async function confirmCopy(): Promise<void> {
  const draft = copyDraft.value
  const name = draft?.name.trim()
  if (pending.value || !draft || !name) return
  action.value = 'copy'
  try {
    const flow = { ...copy(draft.source), id: crypto.randomUUID(), name, enabled: false }
    await desktop.save(flow)
    copyDraft.value = undefined
    await store.refresh()
    await router.push({ name: 'editor', params: { id: flow.id } })
  } catch (cause) {
    toast.add({ title: errorMessage(cause), color: 'error' })
  } finally {
    action.value = undefined
  }
}

const flowSearch = ref('')
const flowSections = computed(() => {
  const q = flowSearch.value.trim().toLowerCase()
  return [
    { id: 'owned-workflows', name: '自有流程', builtin: false, workflows: store.data?.workflows ?? [] },
    { id: 'builtin-workflows', name: '系统内置', builtin: true, workflows: builtinWorkflows }
  ].map(({ workflows, ...section }) => ({
    ...section,
    count: workflows.length,
    workflows: workflows.filter((flow) => flow.name.toLowerCase().includes(q))
  }))
})
</script>

<template>
  <main class="page">
    <div class="page-heading">
      <h1>流程</h1>
      <div class="actions">
        <UInput
          v-model="flowSearch"
          size="sm"
          icon="i-lucide-search"
          placeholder="筛选流程..."
          class="flow-search-input"
        />
        <UButton
          color="neutral"
          variant="outline"
          icon="i-lucide-sparkles"
          :disabled="pending"
          @click="aiOpen = !aiOpen"
          >AI 生成</UButton
        >
        <UButton icon="i-lucide-plus" :loading="action === 'new'" :disabled="pending" @click="create()"
          >新建流程</UButton
        >
      </div>
    </div>
    <div v-if="aiOpen" class="surface ai-panel">
      <div class="section-title"><UIcon name="i-lucide-sparkles" /> AI 生成流程</div>
      <label for="prompt">流程需求</label>
      <UTextarea id="prompt" v-model="prompt" :rows="4" :maxlength="8000" class="full-width" />
      <div class="actions">
        <UButton :loading="action === 'generate'" :disabled="pending || !prompt.trim()" @click="create(true)"
          >生成草稿</UButton
        >
        <RouterLink v-if="!store.data?.settings.hasAiKey" to="/settings" class="text-link">配置 AI 服务</RouterLink>
      </div>
    </div>

    <section
      v-for="{ id, name, builtin, count, workflows } in flowSections"
      :key="id"
      class="flow-grid flow-section"
      :aria-labelledby="id"
    >
      <h2 :id="id" class="flow-section-heading">{{ name }} <span class="muted">{{ count }} 条</span></h2>
      <article v-for="flow in workflows" :key="flow.id" class="flow-grid-card surface">
        <RouterLink :to="{ name: 'editor', params: { id: flow.id } }" class="flow-grid-card-body">
          <div class="flow-grid-card-top">
            <span
              class="node-icon"
              :data-tone="triggers(flow).length === 1 ? nodeTones[triggers(flow)[0].type] : undefined"
            >
              <UIcon
                :name="triggers(flow).length === 1 ? nodeIcons[triggers(flow)[0].type] : 'i-lucide-workflow'"
                mode="svg"
              />
            </span>
            <div class="actions">
              <span v-if="builtin" class="status">内置只读</span>
              <span v-if="validationErrors.get(flow.id)" class="status danger" :title="validationErrors.get(flow.id)">
                配置无效
              </span>
              <span v-if="triggers(flow).length" class="status" :class="{ online: flow.enabled }">{{
                flow.enabled ? '运行中' : '已停用'
              }}</span>
            </div>
          </div>
          <h3 class="flow-grid-name" :title="flow.name">{{ flow.name }}</h3>
          <div class="flow-grid-meta muted">
            <span v-if="triggers(flow).length">{{ triggers(flow).length }} 个触发器</span>
            <span v-if="triggers(flow).length">·</span>
            <span>{{ flow.nodes.length }} 个节点</span>
          </div>
        </RouterLink>
        <div class="flow-grid-card-footer">
          <UButton
            v-if="!builtin && !inputOf(flow)?.fields.length"
            color="neutral"
            variant="outline"
            size="xs"
            icon="i-lucide-play"
            :aria-label="'手动运行流程 ' + flow.name"
            :loading="running.has(flow.id)"
            :disabled="pending || running.has(flow.id) || Boolean(validationErrors.get(flow.id))"
            @click="run(flow)"
            >运行</UButton
          >
          <UButton
            v-if="!builtin && triggers(flow).length"
            :color="flow.enabled ? 'success' : 'neutral'"
            variant="soft"
            size="xs"
            :icon="flow.enabled ? 'i-lucide-pause' : 'i-lucide-power'"
            :aria-label="(flow.enabled ? '停用流程 ' : '启用流程 ') + flow.name"
            :disabled="pending || running.has(flow.id) || (!flow.enabled && Boolean(validationErrors.get(flow.id)))"
            :loading="toggling === flow.id"
            @click="toggleEnabled(flow)"
            >{{ flow.enabled ? '停用' : '启用' }}</UButton
          >
          <div class="ml-auto actions">
            <UButton
              color="neutral"
              variant="ghost"
              size="xs"
              icon="i-lucide-copy"
              :aria-label="'复制流程 ' + flow.name"
              title="复制流程"
              :disabled="pending"
              @click="requestCopy(flow)"
              ><template v-if="builtin">复制</template></UButton
            >
            <UButton
              v-if="!builtin"
              color="error"
              variant="ghost"
              size="xs"
              icon="i-lucide-trash-2"
              :aria-label="'删除流程 ' + flow.name"
              :title="flow.enabled ? '请先停用流程' : '删除流程'"
              :disabled="pending || flow.enabled || running.has(flow.id)"
              @click="requestDeletion(flow)"
            />
          </div>
        </div>
      </article>
      <p v-if="!workflows.length" class="flow-section-empty muted">
        {{ flowSearch.trim() ? '没有匹配的流程' : '暂无' + name }}
      </p>
    </section>
    <RunResultPanel
      v-if="activeRunTask"
      v-model:selected="runSelected"
      class="workflows-run-panel"
      :run="activeRun"
      :title="activeRun?.name ?? activeRunTask.name"
      closable
      show-status
      @close="activeRunTask = undefined"
    />
    <RunEntryDialog :graph="runChoice" @select="runFrom" @close="runChoice = undefined" />
    <UModal
      :open="Boolean(copyDraft)"
      title="复制流程"
      :close="!pending"
      :dismissible="!pending"
      @update:open="!$event && closeCopyDialog()"
    >
      <template #body>
        <form v-if="copyDraft" id="copy-workflow-form" class="fields" @submit.prevent="confirmCopy">
          <label for="copy-workflow-name">新流程名称</label>
          <UInput
            id="copy-workflow-name"
            v-model="copyDraft.name"
            :maxlength="100"
            :disabled="pending"
            autofocus
            class="full-width"
          />
        </form>
      </template>
      <template #footer>
        <UButton color="neutral" variant="outline" :disabled="pending" @click="closeCopyDialog">取消</UButton>
        <UButton
          type="submit"
          form="copy-workflow-form"
          :disabled="pending || !copyDraft?.name.trim()"
          :loading="action === 'copy'"
          >复制</UButton
        >
      </template>
    </UModal>
    <UModal
      :open="Boolean(deletion)"
      :close="!pending"
      :dismissible="!pending"
      title="删除流程"
      :description="deletion ? '删除「' + deletion.name + '」后无法恢复。' : undefined"
      @update:open="!$event && closeDeletion()"
    >
      <template #footer>
        <UButton color="neutral" variant="outline" :disabled="pending" @click="closeDeletion">取消</UButton>
        <UButton color="error" :loading="action === 'remove'" @click="confirmDeletion">确认删除</UButton>
      </template>
    </UModal>
  </main>
</template>

<style scoped>
.workflows-run-panel {
  position: fixed;
  top: 64px;
  right: 12px;
  bottom: 14px;
  z-index: 30;
}
</style>
