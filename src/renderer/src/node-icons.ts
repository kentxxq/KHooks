import type { FlowNode } from '../../shared/workflow'

export const nodeIcons = {
  manual: 'i-lucide-mouse-pointer-2',
  interval: 'i-lucide-timer',
  fileWatch: 'i-lucide-folder-search',
  httpPoll: 'i-lucide-refresh-cw',
  system: 'i-lucide-monitor',
  condition: 'i-lucide-git-branch',
  http: 'i-lucide-send',
  delay: 'i-lucide-hourglass',
  data: 'i-lucide-braces',
  notification: 'i-lucide-bell',
  fileRead: 'i-lucide-file-text',
  fileWrite: 'i-lucide-file-pen-line',
  fileCopy: 'i-lucide-copy',
  llm: 'i-lucide-brain',
  input: 'i-lucide-log-in',
  output: 'i-lucide-log-out',
  call: 'i-lucide-workflow',
  parallel: 'i-lucide-list-tree',
  extract: 'i-lucide-filter',
  vote: 'i-lucide-list-ordered',
  collect: 'i-lucide-layers',
  valueChange: 'i-lucide-diff'
} as const

type Tone = 'trigger' | 'neutral' | 'logic' | 'action' | 'workflow'
const groups: [Tone, FlowNode['type'][]][] = [
  ['trigger', ['manual', 'interval', 'fileWatch', 'system']],
  ['neutral', ['input', 'output']],
  ['logic', ['condition', 'parallel', 'collect', 'vote', 'delay', 'data', 'extract', 'valueChange']],
  ['action', ['httpPoll', 'http', 'notification', 'fileRead', 'fileWrite', 'fileCopy', 'llm']],
  ['workflow', ['call']]
]
export const nodeTones = Object.fromEntries(groups.flatMap(([tone, types]) => types.map((t) => [t, tone]))) as Record<
  FlowNode['type'],
  Tone
>
