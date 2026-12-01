<script setup lang="ts">
import { useToast } from '@nuxt/ui/composables/useToast'
import { fileEvents, methods, type FlowNode } from '../../../../shared/workflow'
import { desktop, errorMessage } from '../../model'
import VariableInput from '../VariableInput.vue'
import { clampNumber, toggleListItem, type VariableField } from './helpers'

const props = defineProps<{
  node: FlowNode
  fields: VariableField[]
  readonly: boolean
}>()
const emit = defineEmits<{ change: [node: FlowNode] }>()

const toast = useToast()
const watchTargetOptions = [
  { value: 'file', label: '单个文件' },
  { value: 'directory', label: '目录' }
]
const formatOptions = [
  { value: 'text', label: '文本' },
  { value: 'json', label: 'JSON' }
]
const methodOptions = methods.map((value) => ({ value, label: value }))

function change<N extends FlowNode>(node: N, patch: Partial<N>): void {
  emit('change', { ...node, ...patch })
}

function selectFileEvent(event: keyof typeof fileEvents, checked: boolean): void {
  if (props.node.type !== 'fileWatch') return
  change(props.node, { events: toggleListItem(props.node.events, event, checked) })
}

async function pickPath(): Promise<void> {
  const node = props.node
  if (node.type !== 'fileWatch' && node.type !== 'fileRead' && node.type !== 'fileWrite') return
  try {
    const path = await desktop.pickPath(
      node.type === 'fileWatch' ? node.target : node.type === 'fileRead' ? 'file' : 'write'
    )
    if (path !== undefined && props.node.id === node.id) change(props.node as typeof node, { path })
  } catch (cause) {
    toast.add({ title: errorMessage(cause), color: 'error' })
  }
}

async function pickCopyPath(field: 'source' | 'destination', target: 'file' | 'directory' | 'write'): Promise<void> {
  const id = props.node.id
  try {
    const path = await desktop.pickPath(target)
    if (path !== undefined && props.node.id === id && props.node.type === 'fileCopy')
      change(props.node, { [field]: path })
  } catch (cause) {
    toast.add({ title: errorMessage(cause), color: 'error' })
  }
}

function setHeader(index: number, field: 'name' | 'value', value: string): void {
  if (props.node.type !== 'http' && props.node.type !== 'httpPoll') return
  change(props.node, {
    headers: props.node.headers.map((header, i) => (i === index ? { ...header, [field]: value } : header))
  })
}
</script>

<template>
  <template v-if="node.type === 'delay'">
    <label for="delay-seconds">等待秒数</label>
    <UInput
      id="delay-seconds"
      type="number"
      :min="1"
      :max="86400"
      :model-value="node.seconds"
      :disabled="readonly"
      class="full-width"
      @update:model-value="change(node, { seconds: clampNumber($event, node.seconds, 1, 86400) })"
    />
  </template>
  <template v-if="node.type === 'notification'">
    <label for="notification-title">通知标题</label>
    <VariableInput
      id="notification-title"
      label="通知标题"
      :model-value="node.title"
      :fields="fields"
      :maxlength="100"
      :readonly="readonly"
      @update:model-value="change(node, { title: $event })"
    />
    <VariableInput
      id="notification-body"
      label="通知正文"
      :model-value="node.body"
      :fields="fields"
      :rows="4"
      :maxlength="1000"
      :readonly="readonly"
      expandable
      @update:model-value="change(node, { body: $event })"
    />
  </template>
  <template v-if="node.type === 'fileWatch'">
    <label for="watch-target">监听类型</label>
    <USelect
      id="watch-target"
      class="full-width"
      :model-value="node.target"
      :items="watchTargetOptions"
      :disabled="readonly"
      @update:model-value="change(node, { target: $event as typeof node.target, path: '', recursive: false })"
    />
    <UCheckbox
      v-if="node.target === 'directory'"
      label="递归监听"
      :model-value="node.recursive ?? false"
      :disabled="readonly"
      @update:model-value="change(node, { recursive: Boolean($event) })"
    />
  </template>
  <template v-if="node.type === 'fileWatch' || node.type === 'fileRead' || node.type === 'fileWrite'">
    <label for="local-path">路径</label>
    <div class="actions">
      <UInput
        v-if="node.type === 'fileWatch'"
        id="local-path"
        class="full-width"
        :model-value="node.path"
        :maxlength="4096"
        :disabled="readonly"
        @update:model-value="change(node, { path: String($event) })"
      />
      <VariableInput
        v-else
        id="local-path"
        label="路径"
        class="full-width"
        :model-value="node.path"
        :maxlength="4096"
        :fields="fields"
        :readonly="readonly"
        @update:model-value="change(node, { path: $event })"
      />
      <UButton v-if="!readonly" variant="outline" color="neutral" @click="pickPath">选择</UButton>
    </div>
  </template>
  <template v-if="node.type === 'fileWatch'">
    <div class="check-list">
      <UCheckbox
        v-for="(label, event) in fileEvents"
        :key="event"
        :label="label"
        :model-value="node.events.includes(event)"
        :disabled="readonly"
        @update:model-value="selectFileEvent(event, Boolean($event))"
      />
    </div>
  </template>
  <template v-if="node.type === 'fileCopy'">
    <template v-for="field in ['source', 'destination'] as const" :key="field">
      <label :for="`copy-${field}`">{{ field === 'source' ? '源路径' : '目标路径' }}</label>
      <VariableInput
        :id="`copy-${field}`"
        :label="field === 'source' ? '源路径' : '目标路径'"
        :model-value="node[field]"
        :maxlength="4096"
        :fields="fields"
        :readonly="readonly"
        @update:model-value="change(node, { [field]: $event })"
      />
      <div v-if="!readonly" class="actions">
        <UButton variant="outline" color="neutral" @click="pickCopyPath(field, field === 'source' ? 'file' : 'write')">
          选择文件
        </UButton>
        <UButton variant="outline" color="neutral" @click="pickCopyPath(field, 'directory')">选择目录</UButton>
      </div>
    </template>
    <div class="check-list">
      <UCheckbox
        label="覆盖"
        :model-value="node.overwrite || node.mirror"
        :disabled="readonly || node.mirror"
        @update:model-value="change(node, { overwrite: Boolean($event) })"
      />
      <UCheckbox
        label="完整镜像（删除目标多余项）"
        :model-value="node.mirror"
        :disabled="readonly"
        @update:model-value="change(node, { mirror: Boolean($event) })"
      />
    </div>
  </template>
  <template v-if="node.type === 'fileRead' || node.type === 'fileWrite' || node.type === 'llm'">
    <label for="content-format">{{ node.type === 'llm' ? '输出格式' : '文件格式' }}</label>
    <USelect
      id="content-format"
      class="full-width"
      :model-value="node.format"
      :items="formatOptions"
      :disabled="readonly"
      @update:model-value="change(node, { format: $event as typeof node.format })"
    />
  </template>
  <template v-if="node.type === 'fileWrite'">
    <label for="file-content">写入内容</label>
    <VariableInput
      id="file-content"
      label="写入内容"
      :rows="4"
      :model-value="node.content"
      :fields="fields"
      class="code-input"
      :readonly="readonly"
      @update:model-value="change(node, { content: $event })"
    />
  </template>
  <template v-if="node.type === 'llm'">
    <label for="llm-system">系统提示</label>
    <VariableInput
      id="llm-system"
      label="系统提示"
      :rows="3"
      :model-value="node.system"
      :maxlength="32000"
      :fields="fields"
      :readonly="readonly"
      @update:model-value="change(node, { system: $event })"
    />
    <label for="llm-prompt">用户提示</label>
    <VariableInput
      id="llm-prompt"
      label="用户提示"
      :rows="4"
      :model-value="node.prompt"
      :maxlength="32000"
      :fields="fields"
      :readonly="readonly"
      @update:model-value="change(node, { prompt: $event })"
    />
  </template>
  <template v-if="node.type === 'http' || node.type === 'httpPoll'">
    <template v-if="node.type === 'http'">
      <label for="http-method">请求方法</label>
      <USelect
        id="http-method"
        class="full-width"
        :model-value="node.method"
        :items="methodOptions"
        :disabled="readonly"
        @update:model-value="change(node, { method: $event as typeof node.method })"
      />
    </template>
    <label for="http-url">请求地址</label>
    <UInput
      v-if="node.type === 'httpPoll'"
      id="http-url"
      :model-value="node.url"
      :maxlength="4000"
      class="full-width"
      :disabled="readonly"
      @update:model-value="change(node, { url: String($event) })"
    />
    <VariableInput
      v-else
      id="http-url"
      label="请求地址"
      :model-value="node.url"
      :maxlength="4000"
      :fields="fields"
      :readonly="readonly"
      @update:model-value="change(node, { url: $event })"
    />
    <template v-if="node.type === 'http' && node.method !== 'GET' && node.method !== 'HEAD'">
      <label for="http-body">JSON 请求体</label>
      <VariableInput
        id="http-body"
        label="JSON 请求体"
        :model-value="node.body"
        :rows="4"
        :maxlength="32000"
        :fields="fields"
        class="code-input"
        :readonly="readonly"
        @update:model-value="change(node, { body: $event })"
      />
    </template>
    <template v-if="node.type === 'httpPoll'">
      <label for="poll-path">JSONPath</label>
      <UInput
        id="poll-path"
        :model-value="node.jsonPath"
        :maxlength="200"
        class="full-width"
        :disabled="readonly"
        @update:model-value="change(node, { jsonPath: String($event) })"
      />
    </template>
    <div class="section-row field-group">
      <h3>请求头</h3>
      <UButton
        v-if="!readonly"
        variant="ghost"
        color="neutral"
        size="xs"
        icon="i-lucide-plus"
        :disabled="node.headers.length >= 30"
        @click="change(node, { headers: [...node.headers, { name: '', value: '' }] })"
        >添加</UButton
      >
    </div>
    <div v-for="(header, index) in node.headers" :key="index" class="header-fields">
      <UInput
        :aria-label="'请求头名称 ' + (index + 1)"
        :model-value="header.name"
        :maxlength="100"
        :disabled="readonly"
        @update:model-value="setHeader(index, 'name', String($event))"
      />
      <UInput
        v-if="node.type === 'httpPoll'"
        :aria-label="'请求头值 ' + (index + 1)"
        :model-value="header.value"
        :maxlength="4000"
        :disabled="readonly"
        @update:model-value="setHeader(index, 'value', String($event))"
      />
      <VariableInput
        v-else
        :id="'http-header-value-' + index"
        :label="'请求头值 ' + (index + 1)"
        :model-value="header.value"
        :maxlength="4000"
        :fields="fields"
        :readonly="readonly"
        @update:model-value="setHeader(index, 'value', $event)"
      />
      <UButton
        v-if="!readonly"
        variant="ghost"
        color="neutral"
        icon="i-lucide-x"
        aria-label="删除请求头"
        @click="change(node, { headers: node.headers.filter((_, i) => i !== index) })"
      />
    </div>
  </template>
</template>
