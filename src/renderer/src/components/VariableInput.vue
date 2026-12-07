<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, useAttrs, useTemplateRef, watch } from 'vue'
import { useToast } from '@nuxt/ui/composables/useToast'
import { Extension, type JSONContent } from '@tiptap/core'
import { Slice } from '@tiptap/pm/model'
import { Plugin } from '@tiptap/pm/state'
import type { Editor } from '@tiptap/vue-3'
import { exactFieldRef, formatFieldRef, replaceFieldRefs } from '../../../shared/workflow'
import { btnGhost } from '../model'

defineOptions({ inheritAttrs: false })

const props = defineProps<{
  id: string
  label: string
  fields: { id: string; label: string }[]
  readonly: boolean
  rows?: number
  maxlength?: number
  fieldPath?: boolean
  expandable?: boolean
}>()
const value = defineModel<string>({ required: true })
const attrs = useAttrs()
const toast = useToast()
const editorRef = useTemplateRef<{ editor?: Editor }>('editorRef')
const modalTarget = useTemplateRef<HTMLElement>('modalTarget')
const expanded = ref(false)
const labels = computed(() => new Map(props.fields.map(({ id, label }) => [id, label])))
const content = shallowRef(toDocument(value.value))
const appendMenu = () => (expanded.value && modalTarget.value?.closest<HTMLElement>('[role="dialog"]')) || document.body
const filterFields = ['label', 'id']
const suggestions = computed(() => ({
  allowedPrefixes: null,
  allow: ({ state, range }: { state: Editor['state']; range: { from: number; to: number } }) =>
    !props.fieldPath || (range.from === 1 && range.to === state.doc.content.size - 1)
}))
const mentionMenus = [
  { char: '@', key: undefined },
  { char: '＠', key: 'fullwidthMentionMenu' }
] as const
const mention = (id: string): JSONContent => ({ type: 'mention', attrs: { id, label: labels.value.get(id) ?? id } })

function toDocument(template: string): JSONContent {
  let line: JSONContent[] = []
  const paragraphs: JSONContent[] = [{ type: 'paragraph', content: line }]
  const appendText = (text: string) => {
    for (const part of text.split(/(\r\n|\r|\n)/)) {
      if (part === '\r\n' || part === '\r' || part === '\n')
        paragraphs.push({ type: 'paragraph', attrs: { lineEnding: part }, content: (line = []) })
      else if (part) line.push({ type: 'text', text: part })
    }
  }
  if (props.fieldPath) {
    if (labels.value.has(template)) line.push(mention(template))
    else appendText(template)
  } else {
    let cursor = 0
    replaceFieldRefs(template, (id, expression, offset) => {
      appendText(template.slice(cursor, offset))
      line.push(mention(id))
      cursor = offset + expression.length
      return expression
    })
    appendText(template.slice(cursor))
  }
  return { type: 'doc', content: paragraphs }
}

const toValue = (doc: JSONContent): string =>
  (doc.content ?? [])
    .map(
      (p, i) =>
        (i ? (p.attrs?.lineEnding ?? '\n') : '') +
        (p.content ?? [])
          .map((n) =>
            n.type === 'hardBreak'
              ? '\n'
              : n.type === 'mention'
                ? props.fieldPath
                  ? String(n.attrs?.id ?? '')
                  : formatFieldRef(String(n.attrs?.id ?? ''))
                : (n.text ?? '')
          )
          .join('')
    )
    .join('')

const extensions = [
  Extension.create({
    name: 'variableDocument',
    // 段落保存原换行符，避免编辑文件内容时改写其他行。
    addGlobalAttributes: () => [
      { types: ['paragraph'], attributes: { lineEnding: { default: null, rendered: false, keepOnSplit: false } } }
    ],
    addProseMirrorPlugins: () => [
      new Plugin({
        filterTransaction(tr, state) {
          if (!tr.docChanged || props.maxlength === undefined) return true
          const len = toValue(tr.doc.toJSON()).length
          if (len <= props.maxlength || len < toValue(state.doc.toJSON()).length) return true
          toast.add({ title: `${props.label}超过长度上限`, color: 'error' })
          return false
        }
      })
    ]
  })
]

const editorProps: NonNullable<Editor['options']['editorProps']> = {
  attributes: {
    id: props.id,
    role: 'textbox',
    'aria-label': props.label,
    'aria-multiline': String(Boolean(props.rows)),
    'aria-readonly': String(props.readonly),
    style: `--variable-rows: ${props.rows ?? 1}`
  },
  handleDOMEvents: {
    blur: () => {
      content.value = toDocument(value.value)
      return false
    }
  },
  handleKeyDown: (_view, e) => !props.rows && e.key === 'Enter' && !e.isComposing,
  handlePaste(view, event) {
    const clipboard = event.clipboardData?.getData('text/plain')
    if (!clipboard) return Boolean(event.clipboardData)
    let pasted = props.rows ? clipboard : clipboard.replace(/[\r\n]/g, '')
    if (props.fieldPath) pasted = exactFieldRef(pasted) ?? pasted
    const doc = view.state.schema.nodeFromJSON(toDocument(pasted))
    view.dispatch(view.state.tr.replaceSelection(new Slice(doc.content, 1, 1)).scrollIntoView())
    return true
  },
  clipboardTextSerializer: (slice) => toValue({ type: 'doc', content: slice.content.toJSON() ?? [] })
}

watch(value, (updated) => {
  if (updated !== toValue(content.value)) content.value = toDocument(updated)
})
watch(labels, () => {
  content.value = toDocument(value.value)
})
watch([() => editorRef.value?.editor, () => props.readonly], ([editor, readonly]) => {
  if (!editor) return
  editor.setEditable(!readonly, false)
  editor.view.dom.setAttribute('aria-readonly', String(readonly))
})
watch(modalTarget, async (target) => {
  if (!target || props.readonly) return
  await nextTick()
  if (expanded.value) editorRef.value?.editor?.commands.focus(undefined, { scrollIntoView: false })
})
</script>

<template>
  <div v-if="expandable" class="row-between">
    <label class="lbl" @click="editorRef?.editor?.commands.focus()">{{ label }}</label>
    <UModal v-model:open="expanded" :title="label" :ui="{ content: 'sm:max-w-3xl' }">
      <UButton v-bind="btnGhost" icon="i-lucide-maximize-2" :aria-label="'放大' + label" />
      <template #close="{ ui }"
        ><UButton color="neutral" variant="ghost" icon="i-lucide-x" :aria-label="'关闭' + label" :class="ui.close()"
      /></template>
      <template #body><div ref="modalTarget" /></template>
    </UModal>
  </div>
  <Teleport :to="modalTarget ?? 'body'" :disabled="!expanded || !modalTarget">
    <UEditor
      v-slot="{ editor }"
      ref="editorRef"
      :model-value="content"
      content-type="json"
      :starter-kit="false"
      :image="false"
      :extensions="extensions"
      :editable="!readonly"
      :mention="{ deleteTriggerWithBackspace: true }"
      :editor-props="editorProps"
      class="variable-input"
      :class="[attrs.class, { 'variable-input-single': !rows, 'variable-input-expanded': expanded && modalTarget }]"
      @update:model-value="
        content = $event;
        value = toValue($event)
      "
    >
      <template v-if="!readonly && fields.length">
        <UEditorMentionMenu
          v-for="m in mentionMenus"
          :key="m.char"
          :editor="editor"
          :items="fields"
          :char="m.char"
          :plugin-key="m.key"
          :filter-fields="filterFields"
          :append-to="appendMenu"
          :suggestion="suggestions"
        />
      </template>
    </UEditor>
  </Teleport>
</template>
