import { createSiteConfig, siteId, sites, type FlowNode, type SiteConfig, type Workflow } from './workflow'

export const publicIpWorkflowId = 'builtin-public-ip'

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

export function createPublicIpQuery(configs: SiteConfig[]): Workflow {
  const providers = configs.map(({ id, mode, path }) => {
    const site = sites[id]
    const url = 'json' in site && (mode === 'json' || !('text' in site)) ? site.json : site.text
    return { id, url, mode, selector: mode === 'json' ? path : 'ipPattern' in site ? site.ipPattern.source : '' }
  })
  return chain(publicIpWorkflowId, '查询公网 IP', [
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
}

export const builtinWorkflows: readonly Workflow[] = [
  createPublicIpQuery(siteId.options.map((id) => createSiteConfig(id)))
]

export function builtinWorkflow(id: string): Workflow | undefined {
  return builtinWorkflows.find((flow) => flow.id === id)
}
