<script setup lang="ts">
import { onMounted, onUnmounted, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import productionIcon from '../../../resources/icon.png'
import developmentIcon from '../../../resources/icon-dev.png'
import { desktop, useDesktop } from './model'

const appIcon = import.meta.env.DEV ? developmentIcon : productionIcon
const route = useRoute()
const router = useRouter()
const store = useDesktop()
const navItems = [
  { to: '/', label: '流程', icon: 'i-lucide-workflow', match: ['workflows', 'editor'] },
  { to: '/runs', label: '运行记录', icon: 'i-lucide-history', match: ['runs', 'run'] },
  { to: '/settings', label: '设置', icon: 'i-lucide-settings-2', match: ['settings'] }
] as const

watch(
  () => store.data?.settings.theme,
  (theme) => {
    const dark = theme ? theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches
    document.documentElement.classList.toggle('dark', dark)
    document.documentElement.classList.toggle('light', !dark)
  },
  { immediate: true, flush: 'sync' }
)
const cleanups: (() => void)[] = []
onMounted(() => {
  cleanups.push(
    desktop.subscribe(store.refresh),
    desktop.onNavigate((path) => void router.push(path))
  )
  void store.refresh()
})
onUnmounted(() => cleanups.forEach((fn) => fn()))
</script>

<template>
  <UApp :toaster="{ duration: 3000, max: 3, position: 'bottom-right' }">
    <div class="h-screen flex flex-col overflow-hidden isolate">
      <header
        class="topbar flex-none min-h-[52px] flex items-center justify-between gap-4 px-5 border-b border-[var(--line)] bg-[var(--surface)]"
      >
        <RouterLink
          to="/"
          class="inline-flex items-center gap-[9px] text-base font-bold tracking-[-0.035em]"
          aria-label="KHooks 首页"
        >
          <img class="flex-none" :src="appIcon" alt="" width="26" height="26" /><span>KHooks</span>
        </RouterLink>
        <nav aria-label="主导航" class="seg-group rounded-[10px]">
          <RouterLink
            v-for="item in navItems"
            :key="item.to"
            :to="item.to"
            class="flex items-center gap-1.5 px-[13px] py-[5px] rounded-[7px] text-[13px] font-[560] hover:text-[var(--ui-text-highlighted)]"
            :class="
              (item.match as readonly string[]).includes(String(route.name ?? ''))
                ? 'bg-[var(--surface)] text-[var(--ui-text-highlighted)] shadow-[0_1px_3px_rgb(0_0_0/8%)]'
                : 'dim'
            "
          >
            <UIcon
              :name="item.icon"
              :class="
                (item.match as readonly string[]).includes(String(route.name ?? '')) ? 'text-[var(--accent)]' : ''
              "
            />
            {{ item.label }}
            <span
              v-if="item.to === '/settings' && store.data?.update.state === 'downloaded'"
              class="w-1.5 h-1.5 rounded-full bg-[var(--accent)] flex-none"
              aria-label="有可安装的新版本"
            />
          </RouterLink>
        </nav>
        <div class="w-[138px] shrink-0" />
      </header>
      <div v-if="store.data" class="flex-1 min-h-0 overflow-auto bg-[var(--ui-bg-muted)]"><RouterView /></div>
    </div>
  </UApp>
</template>
