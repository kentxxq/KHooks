import type { FlowNode, Workflow } from './workflow'

export const publicIpWorkflowId = 'builtin-public-ip'

export const publicIpProviders = [
  { id: 'ipify', name: 'ipify', url: 'https://api.ipify.org/', mode: 'text', selector: '' },
  { id: 'aws', name: 'AWS Check IP', url: 'https://checkip.amazonaws.com/', mode: 'text', selector: '' },
  { id: 'icanhazip', name: 'icanhazip', url: 'https://ipv4.icanhazip.com/', mode: 'text', selector: '' },
  { id: 'ipip', name: 'IPIP.NET', url: 'https://myip.ipip.net/', mode: 'text', selector: '^当前 IP[：:]\\s*(\\S+)' },
  {
    id: 'pconline',
    name: '太平洋网络',
    url: 'https://whois.pconline.com.cn/ipJson.jsp?json=true',
    mode: 'json',
    selector: '$.ip'
  },
  {
    id: 'oray',
    name: '贝锐花生壳',
    url: 'https://ddns.oray.com/checkip',
    mode: 'text',
    selector: '^Current IP Address:\\s*(\\S+)'
  },
  {
    id: 'kentxxq',
    name: 'uni.kentxxq.com',
    url: 'https://uni.kentxxq.com/tools/ip',
    mode: 'json',
    selector: '$.ip'
  },
  {
    id: 'tencent',
    name: '腾讯视频',
    url: 'https://vv.video.qq.com/checktime',
    mode: 'text',
    selector: '<ip>\\s*([^<\\s]+)\\s*</ip>'
  }
] as const

function chain(id: string, name: string, nodes: FlowNode[]): Workflow {
  return {
    id,
    name,
    enabled: false,
    nodes: nodes.map((node, index) => ({ ...node, x: index * 260, y: 0 })),
    edges: nodes
      .slice(1)
      .map((node, index) => ({ id: `step-${index}`, from: nodes[index].id, to: node.id, port: 'next' }))
  }
}

const providers = publicIpProviders.map(({ id, url, mode, selector }) => ({ id, url, mode, selector }))

export const builtinWorkflows: readonly Workflow[] = [
  chain(publicIpWorkflowId, '查询公网 IP', [
    { id: 'sites', type: 'data', x: 0, y: 0, name: 'IP 站点', value: JSON.stringify(providers, null, 2) },
    { id: 'loop', type: 'parallel', x: 0, y: 0, name: '并行查询站点', items: '@{sites.value}' },
    {
      id: 'request',
      type: 'http',
      x: 0,
      y: 0,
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
      x: 0,
      y: 0,
      name: '提取 IPv4',
      value: '@{request.body}',
      mode: '@{loop.item.mode}',
      selector: '@{loop.item.selector}',
      check: 'ipv4'
    },
    { id: 'count', type: 'vote', x: 0, y: 0, items: '[]', field: '', value: '@{extract.value}' },
    {
      id: 'output',
      type: 'output',
      x: 0,
      y: 0,
      fields: {
        winnerIp: '@{count.winner}',
        winnerVotes: '@{count.winnerVotes}',
        votes: '@{count.votes}',
        results: '@{count.results}'
      }
    }
  ])
]

export function builtinWorkflow(id: string): Workflow | undefined {
  return builtinWorkflows.find((flow) => flow.id === id)
}
