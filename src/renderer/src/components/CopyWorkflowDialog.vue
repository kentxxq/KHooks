<script setup lang="ts">
import { ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useToast } from '@nuxt/ui/composables/useToast'
import type { Workflow } from '../../../shared/workflow'
import { btnOut, copy, defaultCopyName, desktop, runTask, useDesktop } from '../model'

const props = withDefaults(defineProps<{ source?: Workflow; title?: string; disabled?: boolean }>(), {
  title: '复制流程',
  disabled: false
})
const emit = defineEmits<{ close: [] }>()
const router = useRouter()
const store = useDesktop()
const toast = useToast()
const name = ref('')
const copying = ref(false)

watch(
  () => props.source,
  (source) => (name.value = source ? defaultCopyName(source.name) : ''),
  { immediate: true }
)
const close = () => {
  if (!copying.value && !props.disabled) emit('close')
}
const confirm = () => {
  const source = props.source
  const nextName = name.value.trim()
  if (!source || !nextName || props.disabled) return
  void runTask(
    copying,
    true,
    async () => {
      const flow = { ...copy(source), id: crypto.randomUUID(), name: nextName, enabled: false }
      await desktop.save(flow)
      emit('close')
      await store.refresh()
      await router.push({ name: 'editor', params: { id: flow.id } })
    },
    toast
  )
}
</script>

<template>
  <UModal
    :open="Boolean(source)"
    :title="title"
    :close="!copying && !disabled"
    :dismissible="!copying && !disabled"
    @update:open="!$event && close()"
  >
    <template #body>
      <form v-if="source" id="copy-workflow-form" class="stack" @submit.prevent="confirm">
        <label for="copy-workflow-name" class="lbl">新流程名称</label>
        <UInput
          id="copy-workflow-name"
          v-model="name"
          :maxlength="100"
          :disabled="copying || disabled"
          autofocus
          class="w-full"
        />
      </form>
    </template>
    <template #footer>
      <UButton v-bind="btnOut" :disabled="copying || disabled" @click="close">取消</UButton>
      <UButton
        type="submit"
        form="copy-workflow-form"
        :disabled="copying || disabled || !name.trim()"
        :loading="copying"
        >复制</UButton
      >
    </template>
  </UModal>
</template>
