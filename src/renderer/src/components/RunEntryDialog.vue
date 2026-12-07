<script setup lang="ts">
import { computed } from 'vue'
import type { Graph } from '../../../shared/workflow'
import { btnOut, entryOptions } from '../model'

const props = defineProps<{ graph?: Graph }>()
const emit = defineEmits<{ select: [entryNodeId: string]; close: [] }>()
const options = computed(() => (props.graph ? entryOptions(props.graph) : []))
</script>

<template>
  <UModal :open="Boolean(graph)" title="选择运行入口" @update:open="!$event && emit('close')">
    <template #body>
      <div class="stack">
        <UButton
          v-for="option in options"
          :key="option.value"
          v-bind="btnOut"
          icon="i-lucide-play"
          @click="
            emit('select', option.value);
            emit('close')
          "
          >{{ option.label }}</UButton
        >
      </div>
    </template>
  </UModal>
</template>
