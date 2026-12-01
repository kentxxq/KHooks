import { afterEach, expect, it, vi } from 'vite-plus/test'
import { generateGraph } from '../src/main/network'
import { Storage } from '../src/main/storage'
import { Workflows } from '../src/main/workflows'
import { publicIpWorkflowId } from '../src/shared/builtin-workflows'
import type { Workflow } from '../src/shared/workflow'
import { cleanupResources, createEngine, listen, storageFile } from './helpers'

afterEach(cleanupResources)

function workflow(base: string): Workflow {
  return {
    id: 'flow',
    name: 'IP 回调',
    enabled: false,
    nodes: [
      { id: 'start', type: 'manual', x: 0, y: 0 },
      { id: 'query', type: 'call', x: 230, y: 0, workflowId: publicIpWorkflowId, args: {} },
      {
        id: 'if',
        type: 'condition',
        x: 460,
        y: 0,
        field: 'query.winnerVotes',
        operator: 'gt',
        value: '0'
      },
      {
        id: 'send',
        type: 'http',
        x: 690,
        y: 0,
        url: base + '/call',
        method: 'POST',
        headers: [],
        body: '{"ip":"@{query.winnerIp}","votes":"@{query.winnerVotes}"}'
      },
      {
        id: 'other',
        type: 'http',
        x: 690,
        y: 150,
        url: base + '/other',
        method: 'GET',
        headers: [],
        body: ''
      }
    ],
    edges: [
      { id: 'observe', from: 'start', to: 'query', port: 'next' },
      { id: 'start', from: 'query', to: 'if', port: 'next' },
      { id: 'true', from: 'if', to: 'send', port: 'yes' },
      { id: 'false', from: 'if', to: 'other', port: 'no' }
    ]
  }
}

it('HTTP 非 2xx 的节点记录错误', async () => {
  const base = await listen((_request, response) => {
    response.statusCode = 503
    response.end()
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
  await engine.run('manual')
  expect(store.state.runs[0]).toMatchObject({
    status: 'failed',
    steps: [{ nodeId: 'start' }, { nodeId: 'send', error: 'HTTP 503' }]
  })
})

it('OpenAI 兼容请求只提交模型、提示和节点约定，拒绝模型返回的非法图', async () => {
  const { name, nodes, edges } = workflow('https://fake_url')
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
  const flow: Workflow = {
    id: 'flow',
    name: '定时否分支',
    enabled: false,
    nodes: [
      { id: 'timer', type: 'interval', x: 0, y: 0, seconds: 1 },
      {
        id: 'if',
        type: 'condition',
        x: 230,
        y: 0,
        field: 'timer.triggeredAt',
        operator: 'eq',
        value: 'fake_info'
      },
      { id: 'send', type: 'http', x: 460, y: 0, url: base + '/call', method: 'POST', headers: [], body: '' },
      { id: 'other', type: 'http', x: 460, y: 150, url: base + '/other', method: 'GET', headers: [], body: '' }
    ],
    edges: [
      { id: 'start', from: 'timer', to: 'if', port: 'next' },
      { id: 'true', from: 'if', to: 'send', port: 'yes' },
      { id: 'false', from: 'if', to: 'other', port: 'no' }
    ]
  }
  await engine.save(flow)
  await engine.enable(flow.id, true)
  expect(received).toEqual([])
  await vi.waitFor(() => expect(store.state.runs[0]?.status).toBe('success'), { timeout: 2500 })
  await engine.enable(flow.id, false)
  await engine.drain()
  expect(store.state.runs[0]).toMatchObject({
    edges: ['start', 'false'],
    steps: [
      { nodeId: 'timer' },
      { nodeId: 'if', output: { matched: false } },
      { nodeId: 'other', output: { status: 204 } }
    ]
  })
  await new Promise((done) => setTimeout(done, 1100))
  expect(received).toEqual(['/other'])
})
