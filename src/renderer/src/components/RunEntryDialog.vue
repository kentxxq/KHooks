<script setup lang="ts">
import { computed } from 'vue'
import type { Graph } from '../../../shared/workflow'
import { entryOptions } from '../model'

const props = defineProps<{ graph?: Graph }>()
const emit = defineEmits<{ select: [entryNodeId: string]; close: [] }>()
const options = computed(() => (props.graph ? entryOptions(props.graph) : []))

function select(entryNodeId: string): void {
  emit('select', entryNodeId)
  emit('close')
}
</script>

<template>
  <UModal :open="Boolean(graph)" title="选择运行入口" @update:open="!$event && emit('close')">
    <template #body>
      <div class="fields">
        <UButton
          v-for="option in options"
          :key="option.value"
          color="neutral"
          variant="outline"
          icon="i-lucide-play"
          @click="select(option.value)"
        >
          {{ option.label }}
        </UButton>
      </div>
    </template>
  </UModal>
</template>
