import { readFile, writeFile } from 'node:fs/promises'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { generateGraph, probe, type Fetch } from '../src/main/network'
import { Storage } from '../src/main/storage'
import { Workflows } from '../src/main/workflows'
import { changeKey, type Workflow } from '../src/shared/workflow'
import { cleanupResources, createEngine, listen, storageFile, waitForRun } from './helpers'

afterEach(cleanupResources)

const site = { id: 'ipify', mode: 'text', path: '' } as const

function workflow(base: string): Workflow {
  return {
    id: 'flow',
    name: 'IP 回调',
    enabled: false,
    nodes: [
      { id: 'ip', type: 'ip', x: 0, y: 0, sites: [site], seconds: 1 },
      {
        id: 'if',
        type: 'condition',
        x: 230,
        y: 0,
        field: 'ip.distinctIpCount',
        operator: 'eq',
        value: '1'
      },
      {
        id: 'send',
        type: 'http',
        x: 460,
        y: 0,
        url: base + '/call',
        method: 'POST',
        headers: [],
        body: '{"ip":"@{ip.winnerIp}","count":"@{ip.distinctIpCount}"}'
      },
      {
        id: 'other',
        type: 'http',
        x: 460,
        y: 150,
        url: base + '/other',
        method: 'GET',
        headers: [],
        body: ''
      }
    ],
    edges: [
      { id: 'start', from: 'ip', to: 'if', port: 'next' },
      { id: 'true', from: 'if', to: 'send', port: 'yes' },
      { id: 'false', from: 'if', to: 'other', port: 'no' }
    ]
  }
}

it('加载旧数据时升级站点和上游变量，保留流程图并停用旧 IP 触发流程', async () => {
  const file = await storageFile()
  const store = new Storage(file)
  const cip = { id: 'cip', mode: 'text', path: '' }
  const oldConfig = {
    type: 'ip',
    seconds: 1,
    sites: [site, { id: 'sohu', mode: 'text', path: '' }, cip]
  }
  const flow = workflow('https://fake_url')
  const oldBody = '{"ip":"{{ ip.winnerIp }}","count":"{{ip.distinctIpCount}}"}'
  const body = '{"ip":"@{ip.winnerIp}","count":"@{ip.distinctIpCount}"}'
  const oldFlow = {
    ...flow,
    nodes: flow.nodes.map((node) => (node.id === 'send' ? { ...node, body: oldBody } : node))
  }
  const previousIp = '203.0.113.10'
  await writeFile(
    file,
    JSON.stringify({
      ...store.state,
      version: 1,
      workflows: [
        {
          ...oldFlow,
          enabled: true,
          nodes: [{ ...oldFlow.nodes[0], ...oldConfig }, ...oldFlow.nodes.slice(1)]
        },
        {
          ...flow,
          id: 'cip-only',
          enabled: true,
          nodes: [{ ...flow.nodes[0], ...oldConfig, sites: [cip] }, ...flow.nodes.slice(1)]
        }
      ],
      components: [
        { id: 'legacy', name: '旧触发器', config: oldConfig },
        {
          id: 'file',
          name: '旧文件组件',
          config: {
            type: 'fileWrite',
            format: 'text',
            path: 'C:/fake_info',
            content: '{{ip.winnerIp}}'
          }
        }
      ],
      queue: [{ id: 'task', flow: oldFlow, payload: {}, allowDisabled: true }],
      runs: [
        {
          id: 'run',
          workflowId: flow.id,
          name: flow.name,
          workflow: oldFlow,
          status: 'success',
          startedAt: '2026-01-01T00:00:00.000Z',
          finishedAt: '2026-01-01T00:00:01.000Z',
          steps: [],
          edges: []
        }
      ],
      baselines: { [flow.id]: previousIp },
      samples: { [flow.id]: { winnerIp: previousIp } }
    })
  )

  await store.open()

  const expectedSites = [site, { id: 'kentxxq', mode: 'json', path: '$.ip' }]
  expect(store.state.workflows[0].nodes[0]).toMatchObject({ sites: expectedSites })
  expect(store.state.workflows[0].nodes[2]).toMatchObject({ body })
  expect(store.state.workflows[0]).toMatchObject({ enabled: false, edges: oldFlow.edges })
  expect(store.state.workflows[0].nodes.map((node) => node.id)).toEqual(oldFlow.nodes.map((node) => node.id))
  expect(store.state.workflows[1]).toMatchObject({ enabled: false })
  expect(store.state.workflows[1].nodes[0]).toMatchObject({ sites: [] })
  expect(store.state.components[0].config).toMatchObject({ sites: expectedSites })
  expect(store.state.components[1].config).toMatchObject({ content: '@{ip.winnerIp}' })
  expect(store.state.queue[0].flow.nodes[2]).toMatchObject({ body })
  expect(store.state.runs[0].workflow.nodes[2]).toMatchObject({ body })
  expect(store.state.version).toBe(2)
  expect(store.state.baselines).not.toHaveProperty(flow.id)
  expect(store.state.samples).not.toHaveProperty(flow.id)
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(store.state)
})

it('手动运行保存可跨重启读取的 IP 基线，并保留最后一次采纳的地址', async () => {
  const file = await storageFile()
  const store = new Storage(file)
  await store.open()
  let currentIp = '203.0.113.10'
  const fetcher: Fetch = async () => new Response(currentIp)
  const engine = createEngine({ store, fetcher })
  const key = changeKey('demo', 'ip')
  const { id, enabled, ...graph } = {
    id: 'demo',
    enabled: false,
    name: '手动运行 IP 流程',
    nodes: [
      { id: 'start', type: 'manual', x: -230, y: 0 },
      { id: 'ip', type: 'ip', x: 0, y: 0, sites: [site] },
      { id: 'data', type: 'data', x: 230, y: 0, value: '{}' }
    ],
    edges: [
      { id: 'observe', from: 'start', to: 'ip', port: 'next' },
      { id: 'next', from: 'ip', to: 'data', port: 'next' }
    ]
  } satisfies Workflow
  await engine.save({ ...graph, id, enabled })
  await engine.run(id, undefined, 'saved')
  expect(store.state.runs[0].steps[1].output).toMatchObject({
    previousIp: null,
    winnerIp: '203.0.113.10',
    changed: false
  })
  expect(store.state.samples[key]).toMatchObject({ previousIp: null, winnerIp: '203.0.113.10' })

  const reopened = new Storage(file)
  await reopened.open()
  const restarted = createEngine({ store: reopened, fetcher })
  currentIp = '203.0.113.11'
  await restarted.run(id, undefined, 'saved')
  expect(reopened.state.runs[0].steps[1].output).toMatchObject({
    previousIp: '203.0.113.10',
    winnerIp: '203.0.113.11',
    changed: true
  })

  currentIp = ''
  await restarted.run(id, undefined, 'saved')
  expect(reopened.state.runs[0]).toMatchObject({
    status: 'failed',
    steps: [{ nodeId: 'start' }, { nodeId: 'ip', error: '未能确定公网 IPv4' }]
  })
  expect(reopened.state.samples[key]).toMatchObject({
    previousIp: '203.0.113.11',
    winnerIp: null
  })
  expect(reopened.state.baselines[key]).toBe('203.0.113.11')

  const changedGraph = {
    ...graph,
    nodes: graph.nodes.map((node) =>
      node.type === 'ip' ? { ...node, sites: [{ ...site, id: 'aws' as const }] } : node
    )
  }
  currentIp = '203.0.113.12'
  await restarted.run(id, changedGraph, 'preview')
  expect(reopened.state.runs[0].steps[1].output).toMatchObject({
    previousIp: null,
    winnerIp: '203.0.113.12'
  })
  expect(reopened.state.baselines[key]).toBe('203.0.113.11')
})

it('跨重启保留基线，每次检测都有记录，同一变化只请求一次', async () => {
  let current = '203.0.113.10'
  const captures: { path?: string; body: unknown }[] = []
  const base = await listen(async (request, response) => {
    if (request.url === '/ip') {
      response.end(current)
      return
    }
    const data: Buffer[] = []
    for await (const chunk of request) data.push(chunk)
    const body = Buffer.concat(data).toString()
    captures.push({ path: request.url, body: body ? JSON.parse(body) : null })
    response.statusCode = 204
    response.end()
  })
  const fetcher: Fetch = (url, init) =>
    fetch(String(url).startsWith('https://api.ipify.org') ? base + '/ip' : url, init)
  const file = await storageFile()
  const first = new Storage(file)
  await first.open()
  const engine = createEngine({ store: first, fetcher })
  const flow = workflow(base)
  flow.nodes = flow.nodes
    .filter((node) => node.id !== 'other')
    .map((node) => (node.type === 'condition' ? { ...node, field: 'ip.changed', value: 'true' } : node))
  flow.nodes.unshift({ id: 'interval', type: 'interval', x: -230, y: 0, seconds: 1 })
  flow.edges = flow.edges.filter((edge) => edge.id !== 'false')
  flow.edges.unshift({ id: 'observe', from: 'interval', to: 'ip', port: 'next' })
  await engine.save(flow)
  await engine.enable('flow', true)
  expect(await waitForRun(first)).toMatchObject({ status: 'success', edges: ['observe', 'start'] })
  expect(first.state.baselines[changeKey('flow', 'ip')]).toBe(current)
  expect(captures).toHaveLength(0)
  engine.shutdown()
  await engine.drain()

  current = '203.0.113.11'
  const reopened = new Storage(file)
  await reopened.open()
  const restarted = createEngine({ store: reopened, fetcher })
  restarted.start()
  await vi.waitFor(() => expect(reopened.state.runs).toHaveLength(2), { timeout: 2500 })
  expect(await waitForRun(reopened)).toMatchObject({
    status: 'success',
    edges: ['observe', 'start', 'true'],
    steps: [
      { nodeId: 'interval' },
      { nodeId: 'ip', output: { previousIp: '203.0.113.10', winnerIp: '203.0.113.11', changed: true } },
      { nodeId: 'if', output: { matched: true } },
      { nodeId: 'send', output: { status: 204 } }
    ]
  })
  await vi.waitFor(() => expect(reopened.state.runs).toHaveLength(3), { timeout: 2500 })
  expect(await waitForRun(reopened)).toMatchObject({ status: 'success', edges: ['observe', 'start'] })
  expect(captures).toEqual([{ path: '/call', body: { ip: current, count: 1 } }])
  expect(JSON.parse(await readFile(file, 'utf8')).version).toBe(2)
})

it('站点超时独立失败，HTTP 非 2xx 的节点记录错误', async () => {
  const base = await listen((request, response) => {
    if (request.url === '/hold') return
    response.statusCode = 503
    response.end()
  })
  await expect(probe(site, (_, init) => fetch(base + '/hold', init), 35)).resolves.toEqual({
    id: 'ipify',
    error: '站点请求超时'
  })
  const store = new Storage(await storageFile())
  await store.open()
  const engine = createEngine({ store })
  await engine.save({
    id: 'manual',
    name: '手动请求',
    enabled: false,
    nodes: [
      { id: 'start', x: 0, y: 0, type: 'manual' },
      { id: 'send', x: 230, y: 0, type: 'http', method: 'GET', url: base, headers: [], body: '' }
    ],
    edges: [{ id: 'next', from: 'start', to: 'send', port: 'next' }]
  })
  await expect(engine.run('manual')).rejects.toThrow('请先启用流程')
  await engine.enable('manual', true)
  await engine.run('manual')
  expect(store.state.runs[0]).toMatchObject({
    status: 'failed',
    steps: [{ nodeId: 'start' }, { nodeId: 'send', error: 'HTTP 503' }]
  })
})

it('OpenAI 兼容请求只提交模型、提示和节点约定，拒绝模型返回的非法图', async () => {
  const { name, nodes, edges } = workflow('https://fake_url')
  nodes.unshift({ id: 'manual', type: 'manual', x: -230, y: 0 })
  edges.unshift({ id: 'observe', from: 'manual', to: 'ip', port: 'next' })
  const valid = { name, nodes, edges }
  const captures: { path?: string; body: Record<string, unknown> }[] = []
  let value: unknown = valid
  const base = await listen(async (request, response) => {
    const parts: Buffer[] = []
    for await (const chunk of request) parts.push(chunk)
    captures.push({ path: request.url, body: JSON.parse(Buffer.concat(parts).toString()) })
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(value) } }] }))
  })
  const options = { url: base + '/v1', key: 'fake_key', model: 'fake_info' }
  const store = new Storage(await storageFile())
  await store.open()
  const workflows = new Workflows(store, createEngine({ store }))
  const generate = async () => workflows.createFromGraph(await generateGraph(options, '编排公网 IP 查询'))
  const created = await generate()
  expect(created).toMatchObject({ ...valid, enabled: false })
  expect(workflows.get(created.id)).toEqual(created)
  expect(captures[0].path).toBe('/v1/chat/completions')
  expect(captures[0].body).toMatchObject({
    model: 'fake_info',
    messages: [{ role: 'system' }, { role: 'user', content: '编排公网 IP 查询' }]
  })
  expect(Object.keys(captures[0].body).sort()).toEqual(['messages', 'model'])
  value = { ...valid, edges: [] }
  await expect(generate()).rejects.toThrow('未通过校验')
  expect(store.state.workflows).toHaveLength(1)
})

it('定时流程命中否分支，停用后不再调度', async () => {
  const received: string[] = []
  const base = await listen((request, response) => {
    received.push(request.url ?? '')
    response.writeHead(204).end()
  })
  const store = new Storage(await storageFile())
  await store.open()
  const engine = createEngine({ store })
  const flow = workflow(base)
  flow.nodes.splice(
    0,
    2,
    { id: 'ip', type: 'interval', x: 0, y: 0, seconds: 1 },
    {
      id: 'if',
      type: 'condition',
      x: 230,
      y: 0,
      field: 'ip.triggeredAt',
      operator: 'eq',
      value: 'fake_info'
    }
  )
  await engine.save(flow)
  await engine.enable(flow.id, true)
  expect(received).toEqual([])
  await vi.waitFor(() => expect(store.state.runs[0]?.status).toBe('success'), { timeout: 2500 })
  await engine.enable(flow.id, false)
  await engine.drain()
  expect(store.state.runs[0]).toMatchObject({
    edges: ['start', 'false'],
    steps: [
      { nodeId: 'ip' },
      { nodeId: 'if', output: { matched: false } },
      { nodeId: 'other', output: { status: 204 } }
    ]
  })
  await new Promise((done) => setTimeout(done, 1100))
  expect(received).toEqual(['/other'])
})
