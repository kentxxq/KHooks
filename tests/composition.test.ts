import { setTimeout as wait } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { collectBatch } from '../src/main/batch'
import { Storage } from '../src/main/storage'
import { publicIpWorkflowId } from '../src/shared/builtin-workflows'
import type { FlowNode } from '../src/shared/workflow'
import { cleanupResources, createEngine, createStore, jsonResponse, stubFetch, workflow } from './helpers'

afterEach(cleanupResources)

const position = { x: 0, y: 0 }

function chain(id: string, nodes: FlowNode[]) {
  return workflow(
    id,
    nodes,
    nodes.slice(1).map((node, index) => ({ id: `edge-${index}`, from: nodes[index].id, to: node.id, port: 'next' }))
  )
}

function gate() {
  let open!: () => void
  const ready = new Promise<void>((resolve) => {
    open = resolve
  })
  return { ready, open }
}

it('调用子工作流时保留参数类型，向父流程返回字段并记录子步骤', async () => {
  const { store } = await createStore()
  const engine = createEngine({ store })
  const child = chain('child', [
    { ...position, id: 'input', type: 'input', fields: [{ key: 'count', type: 'number' }] },
    { ...position, id: 'output', type: 'output', fields: { count: '@{input.count}' } }
  ])
  await engine.save(child)
  await engine.save(
    chain('parent', [
      { ...position, id: 'input', type: 'input', fields: [{ key: 'count', type: 'number' }] },
      { ...position, id: 'call', type: 'call', workflowId: child.id, args: { count: '@{input.count}' } },
      { ...position, id: 'result', type: 'data', value: '"@{call.count}"' }
    ])
  )

  await expect(engine.run('parent', undefined, 'saved', { count: '42' })).rejects.toThrow('需要 number 类型')
  await engine.run('parent', undefined, 'saved', { count: 42 })
  expect(store.state.runs).toHaveLength(1)
  const [run] = store.state.runs
  expect(run.status).toBe('success')
  expect(run.steps.at(-1)?.output).toEqual({ value: 42 })
  expect(run.steps.find((step) => step.type === 'call')?.calls).toMatchObject([
    { workflow: { id: child.id }, steps: [{ type: 'input' }, { type: 'output' }], edges: ['edge-0'] }
  ])

  await expect(
    engine.save(
      chain(child.id, [
        { ...position, id: 'input', type: 'input', fields: [{ key: 'count', type: 'number' }] },
        { ...position, id: 'output', type: 'output', fields: { renamed: '@{input.count}' } }
      ])
    )
  ).rejects.toThrow('不能修改输入输出契约')
  await expect(
    engine.save(
      chain(child.id, [
        child.nodes[0],
        { ...position, id: 'cycle', type: 'call', workflowId: 'parent', args: { count: '@{input.count}' } },
        child.nodes[1]
      ])
    )
  ).rejects.toThrow('不能形成环路')
})

it('子工作流失败后从调用节点的失败出口继续', async () => {
  const { store } = await createStore()
  const fetcher = stubFetch(() => new Response(null, { status: 503 }))
  const engine = createEngine({ store, fetcher })
  await engine.save(
    chain('child', [
      { ...position, id: 'request', type: 'http', method: 'GET', url: 'https://fake_url', headers: [], body: '' }
    ])
  )
  await engine.save(
    workflow(
      'parent',
      [
        { ...position, id: 'call', type: 'call', workflowId: 'child', args: {} },
        { ...position, id: 'fallback', type: 'data', value: '"@{call.error.message}"' }
      ],
      [{ id: 'handled', from: 'call', to: 'fallback', port: 'error' }]
    )
  )

  await engine.run('parent', undefined, 'saved')
  expect(store.state.runs[0]).toMatchObject({
    status: 'success',
    edges: ['handled'],
    steps: [
      { type: 'call', error: 'HTTP 503', calls: [{ steps: [{ type: 'http', error: 'HTTP 503' }] }] },
      { type: 'data', output: { value: 'HTTP 503' } }
    ]
  })
})

it('重新打开队列后仍按接收任务时的子工作流快照执行', async () => {
  const { store, file } = await createStore()
  const blocked = stubFetch((_url, { signal }) =>
    wait(60_000, new Response(null, { status: 204 }), { signal: signal ?? undefined })
  )
  const engine = createEngine({ store, fetcher: blocked })
  const child = (version: number) =>
    chain('child', [{ ...position, id: 'output', type: 'output', fields: { version: String(version) } }])
  const parent = chain('parent', [
    { ...position, id: 'request', type: 'http', method: 'GET', url: 'https://fake_url', headers: [], body: '' },
    { ...position, id: 'call', type: 'call', workflowId: 'child', args: {} },
    { ...position, id: 'result', type: 'data', value: '"@{call.version}"' }
  ])
  await engine.save(child(1))
  await engine.save({ ...parent, busyPolicy: 'queue' })
  await engine.run(parent.id, undefined, 'saved')
  await vi.waitFor(() => expect(blocked.calls).toHaveLength(1))
  await engine.save(child(2))
  engine.shutdown()
  await engine.drain()
  expect(store.state.queue).toHaveLength(1)

  const reopened = new Storage(file)
  await reopened.open()
  const resumed = createEngine({ store: reopened, fetcher: stubFetch(() => new Response(null, { status: 204 })) })
  resumed.start()
  await resumed.drain()
  const [run] = reopened.state.runs
  expect(run.status).toBe('success')
  expect(run.steps.at(-1)?.output).toEqual({ value: 1 })
  expect(reopened.state.queue).toEqual([])
})

it('并行遍历子工作流最多并发十项，保留输入顺序和单项失败', async () => {
  const { store } = await createStore()
  const first = gate()
  const remaining = gate()
  const returned: number[] = []
  const fetcher = stubFetch(async (url) => {
    const index = Number(url.pathname.slice(1))
    await (index === 0 ? first.ready : remaining.ready)
    returned.push(index)
    return index === 3 ? new Response(null, { status: 503 }) : jsonResponse({ index })
  })
  const engine = createEngine({ store, fetcher })
  await engine.save(
    chain('child', [
      { ...position, id: 'input', type: 'input', fields: [{ key: 'index', type: 'number' }] },
      {
        ...position,
        id: 'http',
        type: 'http',
        method: 'GET',
        url: 'https://fake_url/@{input.index}',
        headers: [],
        body: ''
      },
      { ...position, id: 'output', type: 'output', fields: { index: '@{http.body.index}' } }
    ])
  )
  const items = Array.from({ length: 12 }, (_, index) => index)
  await engine.save(
    chain('parent', [
      { ...position, id: 'batch', type: 'parallel', items: JSON.stringify(items) },
      { ...position, id: 'call', type: 'call', workflowId: 'child', args: { index: '@{batch.item}' } },
      { ...position, id: 'collect', type: 'collect', value: '@{call.index}' },
      { ...position, id: 'result', type: 'data', value: '"@{collect.results}"' }
    ])
  )

  const run = engine.run('parent', undefined, 'saved')
  void run.catch(() => {})
  try {
    await vi.waitFor(() => expect(fetcher.calls).toHaveLength(10))
    remaining.open()
    await vi.waitFor(() => expect(returned).toHaveLength(11))
  } finally {
    remaining.open()
    first.open()
    await run
  }
  const [record] = store.state.runs
  expect(record.status).toBe('success')
  expect(returned.at(-1)).toBe(0)
  expect(record.steps.find((step) => step.type === 'call')?.calls?.map((call) => call.item)).toEqual(items)
  expect(record.steps.at(-1)?.output).toEqual({
    value: items.map((index) =>
      index === 3 ? { index, item: index, error: 'HTTP 503' } : { index, item: index, value: index }
    )
  })
})

it('取消并行遍历后不再开始剩余项', async () => {
  const controller = new AbortController()
  const inFlight = gate()
  const execute = vi.fn(() => inFlight.ready)
  const items = Array.from({ length: 12 }, (_, index) => index)
  const result = collectBatch(items, controller.signal, execute)
  expect(execute.mock.calls).toHaveLength(10)
  controller.abort(new Error('测试取消'))
  inFlight.open()
  await expect(result).rejects.toThrow('测试取消')
  expect(execute.mock.calls).toHaveLength(10)
})

it('调用内置查询后只在公网 IP 发生变化时走条件的「是」分支', async () => {
  const { store, file } = await createStore()
  let ip = '203.0.113.10'
  const notify = vi.fn()
  const fetcher = stubFetch((url) => {
    if (url.hostname === 'api.ipify.org')
      return url.searchParams.has('format') ? jsonResponse({ ip }) : new Response(ip)
    if (url.hostname === 'checkip.amazonaws.com') return new Response(ip)
    return new Response(null, { status: 503 })
  })
  const engine = createEngine({ store, fetcher, notify })
  const monitor = workflow(
    'monitor',
    [
      { ...position, id: 'timer', type: 'interval', seconds: 1 },
      { ...position, id: 'query', type: 'call', workflowId: publicIpWorkflowId, args: {} },
      { ...position, id: 'change', type: 'valueChange', value: '@{query.winnerIp}' },
      { ...position, id: 'condition', type: 'condition', field: 'change.changed', operator: 'eq', value: 'true' },
      { ...position, id: 'notify', type: 'notification', title: '公网 IP 已变化', body: '@{query.winnerIp}' }
    ],
    [
      { id: 'query', from: 'timer', to: 'query', port: 'next' },
      { id: 'observe', from: 'query', to: 'change', port: 'next' },
      { id: 'compare', from: 'change', to: 'condition', port: 'next' },
      { id: 'changed', from: 'condition', to: 'notify', port: 'yes' }
    ]
  )
  await engine.save(monitor)

  // 用同一个执行入口手动推进每次采样，避免等待真实计时器。
  for (let attempt = 0; attempt < 2; attempt++) await engine.run('monitor', undefined, 'saved')
  expect(notify).not.toHaveBeenCalled()
  expect(store.state.runs.map((run) => run.steps.find(({ type }) => type === 'valueChange')?.output)).toEqual([
    { changed: false },
    { changed: false }
  ])
  expect(store.state.runs[0].steps.find(({ type }) => type === 'call')?.calls?.[0].steps).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: 'vote', output: { winner: ip, winnerVotes: 2, votes: { [ip]: 2 } } })
    ])
  )
  const reopened = new Storage(file)
  await reopened.open()
  const resumed = createEngine({ store: reopened, fetcher, notify })
  ip = '203.0.113.11'
  const { name, nodes, edges } = monitor
  await resumed.run('monitor', { name, nodes, edges }, 'preview')
  expect(reopened.state.runs[0]).toMatchObject({ status: 'success', source: 'preview' })
  expect(notify.mock.calls).toEqual([['公网 IP 已变化', ip]])

  notify.mockClear()
  notify.mockImplementationOnce(() => {
    throw new Error('测试通知失败')
  })
  await resumed.run('monitor', undefined, 'saved')
  expect(reopened.state.runs[0]).toMatchObject({ status: 'failed' })
  await resumed.run('monitor', undefined, 'saved')
  await resumed.run('monitor', undefined, 'saved')
  expect(notify.mock.calls).toEqual([
    ['公网 IP 已变化', ip],
    ['公网 IP 已变化', ip]
  ])
  expect(reopened.state.runs[1].edges).toEqual(['query', 'observe', 'compare', 'changed'])
  expect(reopened.state.runs[0].edges).toEqual(['query', 'observe', 'compare'])
})
