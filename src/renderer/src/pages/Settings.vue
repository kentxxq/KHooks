<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useIntervalFn } from '@vueuse/core'
import { useToast } from '@nuxt/ui/composables/useToast'
import type { ExternalLink, Theme } from '../../../shared/ipc'
import { releaseLinks } from '../../../shared/app-identity'
import { parseHttpUrl } from '../../../shared/workflow'
import { btnGhost, btnOut, btnOutline, btnSmGhost, btnSmOut, desktop, runTask, useDesktop } from '../model'

const store = useDesktop()
const toast = useToast()
const initial = store.data?.settings
const login = ref(initial?.login ?? false)
const aiUrl = ref(initial?.aiUrl ?? '')
const aiModel = ref(initial?.aiModel ?? '')
const aiKey = ref('')
const showAiKey = ref(false)
const aiUrlError = ref('')
const pending = ref<'save' | 'testAi' | 'theme' | 'autoCheck' | 'check' | 'apply'>()

const theme = computed(() => store.data?.settings.theme ?? 'light')
const autoCheckUpdate = computed(() => store.data?.settings.autoCheckUpdate ?? true)
const hasAiKey = computed(() => store.data?.settings.hasAiKey)
const update = computed(() => store.data?.update)
const version = computed(() => store.data?.version)
const offeredVersion = ref<string>()
const updateOpen = ref(false)
const elapsedSeconds = ref(0)
const applyingUpdate = computed(
  () =>
    pending.value === 'apply' ||
    (updateOpen.value && update.value?.state === 'downloading') ||
    update.value?.state === 'installing'
)
const { pause: stopTimer, resume: startTimer } = useIntervalFn(() => (elapsedSeconds.value += 1), 1000, {
  immediate: false
})
watch(applyingUpdate, (active) => {
  stopTimer()
  if (!active) return
  elapsedSeconds.value = 0
  startTimer()
})
watch([update, pending], ([result, act]) => {
  if (act || !updateOpen.value || result?.state !== 'error') return
  updateOpen.value = false
  toast.add({ title: result.error ?? '更新失败', color: 'error' })
})

const hasUnsavedChanges = computed(() => {
  const s = store.data?.settings
  return Boolean(
    s && (login.value !== s.login || aiUrl.value !== s.aiUrl || aiModel.value !== s.aiModel || aiKey.value.length > 0)
  )
})
const aiConfigured = computed(() =>
  Boolean(aiUrl.value.trim() && aiModel.value.trim() && (hasAiKey.value || aiKey.value.trim()))
)
const updatePercent = computed(() => Math.min(100, Math.max(0, Math.round(update.value?.percent ?? 0))))
const updateStatusLabel = computed(() => {
  const v = update.value?.version
  const labels: Record<string, string> = {
    disabled: '开发版',
    downloaded: `新版本 v${v} 已就绪`,
    downloading: `正在下载 v${v} · ${updatePercent.value}%`,
    installing: '正在启动安装程序',
    checking: '正在检查更新'
  }
  return (update.value?.state && labels[update.value.state]) || '当前版本'
})

function resetDraft() {
  const s = store.data?.settings
  if (!s) return
  login.value = s.login
  aiUrl.value = s.aiUrl
  aiModel.value = s.aiModel
  aiKey.value = ''
  showAiKey.value = false
  aiUrlError.value = ''
}
function validateAiUrl() {
  aiUrlError.value = ''
  try {
    if (aiUrl.value.trim()) parseHttpUrl(aiUrl.value.trim())
    return true
  } catch {
    aiUrlError.value = '请输入有效的 HTTP(S) 地址，地址中不能包含凭据'
    return false
  }
}

const save = (clearKey = false) =>
  validateAiUrl() &&
  runTask(
    pending,
    'save',
    async () => {
      await desktop.settings({
        login: login.value,
        aiUrl: aiUrl.value,
        aiModel: aiModel.value,
        aiKey: clearKey ? '' : aiKey.value || undefined
      })
      await store.refresh()
      aiKey.value = ''
      showAiKey.value = false
      login.value = store.data?.settings.login ?? false
      toast.add({ title: clearKey ? '已移除密钥' : '已保存', color: 'success' })
    },
    toast
  )

const testAi = () =>
  validateAiUrl() &&
  runTask(
    pending,
    'testAi',
    async () => {
      await desktop.testAi({ aiUrl: aiUrl.value, aiModel: aiModel.value, aiKey: aiKey.value || undefined })
      toast.add({ title: 'AI 服务测试成功', color: 'success' })
    },
    toast
  )

const changeTheme = (next: Theme) =>
  next !== theme.value && runTask(pending, 'theme', () => desktop.setTheme(next).then(() => store.refresh()), toast)
const changeAutoCheck = (next: boolean) =>
  next !== autoCheckUpdate.value &&
  runTask(pending, 'autoCheck', () => desktop.setAutoCheckUpdate(next).then(() => store.refresh()), toast)
const openLink = (target: ExternalLink) => runTask(pending, 'check', () => desktop.openExternal(target), toast)
const runUpdate = (action: 'check' | 'apply') => {
  if (action === 'apply') {
    offeredVersion.value = update.value?.version ?? offeredVersion.value
    updateOpen.value = true
  }
  return runTask(
    pending,
    action,
    async () => {
      const res = await desktop.update(action)
      if (res.state === 'error') toast.add({ title: res.error ?? '更新失败', color: 'error' })
      else if (res.state === 'unpublished') toast.add({ title: '暂无已发布版本', color: 'primary' })
      else if (res.state === 'current') toast.add({ title: '已是最新版本', color: 'success' })
      else if (
        action === 'check' &&
        (res.state === 'available' || res.state === 'downloading' || res.state === 'downloaded')
      ) {
        offeredVersion.value = res.version
        updateOpen.value = true
      }
      if (action === 'apply' && res.state !== 'installing' && res.state !== 'downloading') updateOpen.value = false
    },
    toast
  )
}
const extLinks = [
  ['releases', 'Release 页面', releaseLinks.releases],
  ['changelog', 'CHANGELOG', releaseLinks.changelog]
] as const
</script>

<template>
  <main class="page !max-w-[740px] !pb-[84px]">
    <div class="row-between mb-[22px] gap-4">
      <h1>设置</h1>
      <div class="row">
        <span class="status">v{{ version }}</span>
        <span class="status" :class="{ online: aiConfigured }">AI {{ aiConfigured ? '已配置' : '未配置' }}</span>
      </div>
    </div>

    <div class="mb-[18px]">
      <div class="set-grp"><UIcon name="i-lucide-settings-2" /> 常规</div>
      <div class="surface overflow-hidden divide-y divide-[var(--line)]">
        <div class="set-row">
          <label for="launch-on-login" class="lbl">登录 Windows 后自动启动</label>
          <div class="set-end">
            <USwitch id="launch-on-login" v-model="login" :disabled="update?.state === 'disabled'" />
          </div>
        </div>
        <div class="set-row">
          <span id="theme-label" class="lbl">主题</span>
          <div class="set-end">
            <div class="seg-group" role="radiogroup" aria-labelledby="theme-label">
              <button
                v-for="o in [
                  { label: '浅色', value: 'light' as const, icon: 'i-lucide-sun' },
                  { label: '深色', value: 'dark' as const, icon: 'i-lucide-moon' }
                ]"
                :key="o.value"
                type="button"
                role="radio"
                :aria-checked="theme === o.value"
                class="seg-btn"
                :class="{ active: theme === o.value }"
                :disabled="pending === 'theme'"
                @click="changeTheme(o.value)"
              >
                <UIcon :name="o.icon" /> {{ o.label }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div class="mb-[18px]">
      <div class="row-between mb-2">
        <div class="set-grp !mb-0"><UIcon name="i-lucide-sparkles" /> AI 服务</div>
        <div class="row">
          <UButton
            v-bind="btnOutline"
            icon="i-lucide-plug-zap"
            :loading="pending === 'testAi'"
            :disabled="pending === 'save'"
            @click="testAi"
            >测试连接</UButton
          >
          <UButton v-if="hasAiKey" v-bind="btnGhost" :disabled="Boolean(pending)" @click="save(true)">移除密钥</UButton>
        </div>
      </div>
      <div class="surface overflow-hidden divide-y divide-[var(--line)]">
        <div class="set-row !items-start">
          <label for="ai-url" class="lbl pt-1.5">OpenAI 兼容服务地址</label>
          <div class="grid gap-1.5 min-w-0">
            <UInput
              id="ai-url"
              v-model="aiUrl"
              class="w-full"
              :maxlength="1000"
              placeholder="例如 https://api.openai.com/v1"
              :disabled="pending === 'testAi'"
              :aria-invalid="Boolean(aiUrlError)"
              :aria-describedby="aiUrlError ? 'ai-url-error' : undefined"
              @update:model-value="aiUrlError = ''"
            />
            <p v-if="aiUrlError" id="ai-url-error" class="err-txt" role="alert">{{ aiUrlError }}</p>
          </div>
        </div>
        <div class="set-row !items-start">
          <label for="ai-model" class="lbl pt-1.5">模型</label>
          <UInput
            id="ai-model"
            v-model="aiModel"
            class="w-full min-w-0"
            :maxlength="200"
            :disabled="pending === 'testAi'"
          />
        </div>
        <div class="set-row !items-start">
          <label for="ai-key" class="lbl pt-1.5"
            >API 密钥 <span v-if="hasAiKey" class="text-[var(--success)]">· 已保存</span></label
          >
          <div class="flex items-center gap-1.5 min-w-0">
            <UInput
              id="ai-key"
              :type="showAiKey ? 'text' : 'password'"
              v-model="aiKey"
              class="w-full"
              :maxlength="4000"
              autocomplete="off"
              :disabled="pending === 'testAi'"
            />
            <UButton
              v-bind="btnOut"
              :icon="showAiKey ? 'i-lucide-eye-off' : 'i-lucide-eye'"
              :aria-label="showAiKey ? '隐藏密钥' : '显示密钥'"
              @click="showAiKey = !showAiKey"
            />
          </div>
        </div>
      </div>
    </div>

    <div class="mb-[18px]">
      <div class="set-grp"><UIcon name="i-lucide-download" /> 应用更新</div>
      <div class="surface overflow-hidden divide-y divide-[var(--line)]">
        <div class="set-row">
          <label for="auto-check-update" class="lbl">自动检查并预下载新版本</label>
          <div class="set-end">
            <USwitch
              id="auto-check-update"
              :model-value="autoCheckUpdate"
              :disabled="!update || update.state === 'disabled' || pending === 'autoCheck'"
              @update:model-value="changeAutoCheck(Boolean($event))"
            />
          </div>
        </div>
        <div class="set-row">
          <div class="lbl flex items-baseline gap-1.5 whitespace-nowrap">
            <strong>v{{ version }}</strong>
            <span class="text-[13px]" :class="update?.state === 'downloaded' ? 'text-[var(--success)]' : 'dim'"
              >· {{ updateStatusLabel }}</span
            >
          </div>
          <div class="set-end">
            <UButton
              v-if="update?.state === 'downloaded' || update?.state === 'downloading'"
              size="sm"
              icon="i-lucide-download"
              :loading="pending === 'apply'"
              @click="runUpdate('apply')"
              >立即更新</UButton
            >
            <UButton
              v-else
              v-bind="btnSmOut"
              icon="i-lucide-refresh-cw"
              :loading="pending === 'check' || update?.state === 'checking'"
              :disabled="!update || update.state === 'disabled' || applyingUpdate"
              @click="runUpdate('check')"
              >检查更新</UButton
            >
          </div>
        </div>
        <div v-if="update?.state === 'downloading'" class="set-row">
          <UProgress :model-value="updatePercent" class="col-span-full" />
        </div>
        <div class="set-row">
          <span class="lbl dim">相关链接</span>
          <div class="row set-end">
            <a
              v-for="[k, text, href] in extLinks"
              :key="k"
              :href="href"
              class="text-link inline-flex items-center gap-1 text-[13px]"
              @click.prevent="openLink(k)"
              >{{ text }} <UIcon name="i-lucide-external-link"
            /></a>
          </div>
        </div>
      </div>
    </div>

    <div v-if="hasUnsavedChanges" class="sticky-bar">
      <span class="dirty-pill">有未保存更改</span>
      <div class="row">
        <UButton v-bind="btnSmGhost" :disabled="Boolean(pending)" @click="resetDraft">放弃</UButton>
        <UButton size="sm" :loading="pending === 'save'" :disabled="pending === 'testAi'" @click="save()"
          >保存设置</UButton
        >
      </div>
    </div>

    <UModal
      v-model:open="updateOpen"
      :title="`发现新版本 v${offeredVersion}`"
      :description="applyingUpdate ? undefined : '更新完成后，KHooks 将自动重启。'"
      :close="!applyingUpdate"
      :dismissible="!applyingUpdate"
    >
      <template #body v-if="applyingUpdate">
        <p role="status">
          {{
            update?.state === 'installing'
              ? `正在启动安装程序 · 已用 ${elapsedSeconds} 秒`
              : `正在下载 · ${updatePercent}% · 已用 ${elapsedSeconds} 秒`
          }}
        </p>
      </template>
      <template #footer>
        <UButton v-bind="btnOut" :disabled="applyingUpdate" @click="updateOpen = false">稍后</UButton>
        <UButton :loading="applyingUpdate" @click="runUpdate('apply')">立即更新</UButton>
      </template>
    </UModal>
  </main>
</template>
