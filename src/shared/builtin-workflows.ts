import type { FlowNode, Workflow } from './workflow'

export const publicIpWorkflowId = 'builtin-public-ip'
const providerRows = [
  ['ipify', 'ipify', 'https://api.ipify.org/'],
  ['aws', 'AWS Check IP', 'https://checkip.amazonaws.com/'],
  ['icanhazip', 'icanhazip', 'https://ipv4.icanhazip.com/'],
  ['ipip', 'IPIP.NET', 'https://myip.ipip.net/', 'text', '^当前 IP[：:]\\s*(\\S+)'],
  ['pconline', '太平洋网络', 'https://whois.pconline.com.cn/ipJson.jsp?json=true', 'json', '$.ip'],
  ['oray', '贝锐花生壳', 'https://ddns.oray.com/checkip', 'text', '^Current IP Address:\\s*(\\S+)'],
  ['kentxxq', 'uni.kentxxq.com', 'https://uni.kentxxq.com/tools/ip', 'json', '$.ip'],
  ['tencent', '腾讯视频', 'https://vv.video.qq.com/checktime', 'text', '<ip>\\s*([^<\\s]+)\\s*</ip>']
] as const
export const publicIpProviders = providerRows.map(([id, name, url, mode = 'text', selector = '']) => ({
  id,
  name,
  url,
  mode,
  selector
}))
type NodeSpec = { [K in FlowNode as K['type']]: Omit<K, 'x' | 'y'> }[FlowNode['type']]
const chain = (id: string, name: string, nodes: NodeSpec[]): Workflow => ({
  id,
  name,
  enabled: false,
  nodes: nodes.map((node, index) => ({ ...node, x: index * 260, y: 0 }) as FlowNode),
  edges: nodes
    .slice(1)
    .map((node, index) => ({ id: `step-${index}`, from: nodes[index].id, to: node.id, port: 'next' }))
})
const providers = publicIpProviders.map(({ id, url, mode, selector }) => ({ id, url, mode, selector }))

export const builtinWorkflows: readonly Workflow[] = [
  chain(publicIpWorkflowId, '查询公网 IP', [
    { id: 'sites', type: 'data', name: 'IP 站点', value: JSON.stringify(providers, null, 2) },
    { id: 'loop', type: 'parallel', name: '并行查询站点', items: '@{sites.value}' },
    {
      id: 'request',
      type: 'http',
      name: '请求站点',
      method: 'GET',
      url: '@{loop.item.url}',
      body: '',
      headers: [],
      timeoutMs: 5000,
      noStore: true
    },
    {
      id: 'extract',
      type: 'extract',
      name: '提取 IPv4',
      value: '@{request.body}',
      mode: '@{loop.item.mode}',
      selector: '@{loop.item.selector}',
      check: 'ipv4'
    },
    { id: 'count', type: 'vote', items: '[]', field: '', value: '@{extract.value}' },
    {
      id: 'output',
      type: 'output',
      fields: {
        winnerIp: '@{count.winner}',
        winnerVotes: '@{count.winnerVotes}',
        votes: '@{count.votes}',
        results: '@{count.results}'
      }
    }
  ])
]
export const builtinWorkflow = (id: string): Workflow | undefined => builtinWorkflows.find((flow) => flow.id === id)
