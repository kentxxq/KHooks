import { createServer as createHttpServer, type Server } from 'node:http'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import type { ViteDevServer } from 'vite'
import { publicIpWorkflowId } from '../src/shared/builtin-workflows'
import type { Workflow } from '../src/shared/workflow'

let application: ElectronApplication | undefined
let vite: ViteDevServer | undefined
let receiver: Server | undefined

// Playwright 要求 fixture 参数使用对象解构语法。
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  try {
    if (info.status !== info.expectedStatus && application) {
      await (await application.firstWindow()).screenshot({ path: 'debug/tmpfile-AI-e2e-failure.png' })
    }
  } finally {
    const activeReceiver = receiver
    await Promise.allSettled([
      application?.close(),
      vite?.close(),
      activeReceiver
        ? new Promise<void>((done) => {
            activeReceiver.close(() => done())
            activeReceiver.closeAllConnections()
          })
        : undefined
    ])
  }
})

test('在开发版配置并行遍历目标并查看公网 IP 变化的运行记录', async () => {
  await mkdir('debug', { recursive: true })
  const profile = await mkdtemp(resolve('debug/tmpfile-AI-electron-profile-'))
  await writeFile(
    join(profile, 'khooks.json'),
    JSON.stringify({
      version: 1,
      workflows: [],
      baselines: {},
      samples: {},
      runs: [],
      ai: { url: '', model: '', encryptedKey: '' }
    })
  )
  const { resolveConfig } = await import('electron-vite')
  const { createServer } = await import('vite')
  const config = (await resolveConfig({ root: process.cwd() }, 'serve', 'development')).config?.renderer
  if (!config) throw new Error('缺少 Electron 渲染进程配置')
  vite = await createServer({
    ...config,
    configFile: false,
    server: { ...config.server, host: '127.0.0.1', port: 0 }
  })
  await vite.listen()
  const url = vite.resolvedUrls?.local[0]
  if (!url) throw new Error('开发服务器地址不可用')

  const captures: unknown[] = []
  const aiCalls: unknown[] = []
  let callbackStatus = 204
  const server = createHttpServer(async (request, response) => {
    const parts: Buffer[] = []
    for await (const part of request) parts.push(part)
    const body = JSON.parse(Buffer.concat(parts).toString())
    if (request.url === '/v1/chat/completions') {
      aiCalls.push({ body, authorization: request.headers.authorization })
      const draft = {
        name: 'AI 手动流程',
        nodes: [
          { id: 'start', type: 'manual', x: 0, y: 0 },
          { id: 'send', type: 'http', x: 240, y: 0, method: 'POST', url: 'https://fake_url', headers: [], body: '' }
        ],
        edges: [{ id: 'edge', from: 'start', to: 'send', port: 'next' }]
      }
      response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(draft) } }] }))
      return
    }
    captures.push({ path: request.url, body })
    response.writeHead(callbackStatus).end()
  })
  receiver = server
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const address = receiver.address()
  if (!address || typeof address === 'string') throw new Error('回调测试服务地址不可用')

  const launchOptions = {
    args: [process.cwd(), '--user-data-dir=' + profile],
    executablePath: join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe'),
    env: { ...process.env, ELECTRON_RENDERER_URL: url }
  }
  application = await electron.launch(launchOptions)
  const page = await application.firstWindow()
  await expect(page.getByRole('heading', { name: '流程', exact: true })).toBeVisible()
  await expect(page.locator('html')).toHaveClass('light')
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(255, 255, 255)')
  expect(await application.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe('light')
  const rendererErrors: string[] = []
  page.on('pageerror', (error) => rendererErrors.push(error.message))
  const fixture = { ip: '203.0.113.10' }
  await application.evaluate(({ session }, initialIp) => {
    const state = globalThis as typeof globalThis & { fixtureIp: string }
    state.fixtureIp = initialIp
    session.defaultSession.protocol.handle('https', (request) => {
      const url = new URL(request.url)
      if (!['api.ipify.org', 'checkip.amazonaws.com'].includes(url.hostname)) return new Response(null, { status: 404 })
      return url.searchParams.has('format') ? Response.json({ ip: state.fixtureIp }) : new Response(state.fixtureIp)
    })
  }, fixture.ip)

  await page.getByRole('button', { name: '新建流程' }).first().click()
  await page.getByLabel('流程名称').fill('遍历设置')
  await page.evaluate(() => window.khooks.saveComponent({ name: '测试延时', config: { type: 'delay', seconds: 2 } }))
  await page.getByRole('button', { name: '并行遍历', exact: true }).click()
  const inspector = page.locator('aside.inspector')
  const target = inspector.getByLabel('遍历目标', { exact: true })
  await expect(target).toBeDisabled()
  await inspector.getByRole('button', { name: '添加并行遍历' }).click()
  await expect(target).toBeEnabled()
  await target.selectOption('node:http')
  await expect(inspector.getByLabel('请求地址')).toBeVisible()
  await target.selectOption({ label: '组件 · 测试延时' })
  await expect(inspector.locator('legend')).toHaveText('延时等待')
  await target.selectOption(`workflow:${publicIpWorkflowId}`)
  await expect(inspector.getByRole('link', { name: '查看工作流' })).toBeVisible()
  const save = page.getByRole('button', { name: '保存', exact: true })
  await save.click()
  await expect
    .poll(() =>
      page.evaluate(
        async () => (await window.khooks.snapshot()).workflows.find(({ name }) => name === '遍历设置')?.nodes[0]
      )
    )
    .toMatchObject({
      type: 'parallel',
      target: { kind: 'workflow', workflowId: publicIpWorkflowId, args: {} }
    })
  await expect(save).toBeDisabled()

  const monitor: Workflow = {
    id: 'ip-monitor',
    name: '公网地址事件',
    enabled: false,
    nodes: [
      { id: 'timer', type: 'interval', x: 0, y: 0, seconds: 1 },
      { id: 'query', type: 'call', x: 260, y: 0, name: '查询公网 IP', workflowId: publicIpWorkflowId, args: {} },
      { id: 'change', type: 'valueChange', x: 520, y: 0, value: '@{query.winnerIp}' },
      { id: 'condition', type: 'condition', x: 780, y: 0, field: 'change.changed', operator: 'eq', value: 'true' },
      {
        id: 'send',
        type: 'http',
        x: 1040,
        y: 0,
        method: 'POST',
        url: `http://127.0.0.1:${address.port}/changed`,
        headers: [],
        body: '{"ip":"@{query.winnerIp}","count":"@{query.winnerVotes}"}'
      }
    ],
    edges: [
      { id: 'query', from: 'timer', to: 'query', port: 'next' },
      { id: 'observe', from: 'query', to: 'change', port: 'next' },
      { id: 'compare', from: 'change', to: 'condition', port: 'next' },
      { id: 'changed', from: 'condition', to: 'send', port: 'yes' }
    ]
  }
  await page.evaluate((workflow) => window.khooks.save(workflow), monitor)
  await page.getByRole('link', { name: '流程', exact: true }).click()
  await page.getByRole('link', { name: /公网地址事件/ }).click()
  await page.getByRole('button', { name: '启用', exact: true }).click()
  await expect
    .poll(() =>
      page.evaluate(
        async (id) =>
          (await window.khooks.snapshot()).runs.some(
            (run) =>
              run.workflowId === id &&
              run.status === 'success' &&
              run.edges.includes('compare') &&
              !run.edges.includes('changed')
          ),
        monitor.id
      )
    )
    .toBe(true)
  expect(captures).toHaveLength(0)
  await page.screenshot({ path: 'debug/tmpfile-AI-editor.png' })

  await application.evaluate((_, value) => {
    const state = globalThis as typeof globalThis & { fixtureIp: string }
    state.fixtureIp = value
  }, '203.0.113.11')
  await expect.poll(() => captures).toEqual([{ path: '/changed', body: { ip: '203.0.113.11', count: 2 } }])
  let changedRun: string | undefined
  await expect
    .poll(async () => {
      changedRun = await page.evaluate(
        async (id) =>
          (await window.khooks.snapshot()).runs.find(
            (run) => run.workflowId === id && run.status === 'success' && run.edges.includes('changed')
          )?.id,
        monitor.id
      )
      return changedRun
    })
    .toBeTruthy()
  await page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '运行记录' }).click()
  await page.locator(`a[href$="/${changedRun}"]`).click()
  await expect(page.locator('.canvas-island .status')).toHaveText('成功')
  await expect(page.locator('.flow-card.executed')).toHaveCount(5)
  await expect(page.locator('.execution-edge')).toHaveCount(4)
  await expect(page.locator('.vue-flow')).toHaveCSS('color-scheme', 'light')
  await page.getByRole('button', { name: /查询公网 IP/ }).click()
  const callSummary = page.locator('summary').filter({ hasText: '查询公网 IP' })
  await callSummary.click()
  await expect(callSummary.locator('..').locator('pre')).toContainText('"winnerIp": "203.0.113.11"')
  await page.screenshot({ path: 'debug/tmpfile-AI-run.png' })
  await page.getByRole('link', { name: '设置', exact: true }).click()
  await page.getByLabel('OpenAI 兼容服务地址').fill('http://127.0.0.1:' + address.port + '/v1')
  await page.getByLabel('模型', { exact: true }).fill('fake_info')
  await page.getByLabel('API 密钥').fill('fake_key')
  await page.getByRole('button', { name: '保存设置' }).click()
  await expect(page.getByText('已保存', { exact: true })).toBeVisible()
  expect(await readFile(join(profile, 'khooks.json'), 'utf8')).not.toContain('fake_key')

  await page.getByRole('link', { name: '流程', exact: true }).click()
  await page.getByRole('button', { name: 'AI 生成', exact: true }).click()
  await page.getByLabel('流程需求').fill('创建手动发送 HTTP 请求的流程')
  await page.getByRole('button', { name: '生成草稿' }).click()
  await expect(page.getByLabel('流程名称')).toHaveValue('AI 手动流程')
  await expect(page.getByRole('button', { name: '启用', exact: true })).toBeEnabled()
  expect(aiCalls).toMatchObject([{ authorization: 'Bearer fake_key', body: { model: 'fake_info' } }])
  expect(captures).toHaveLength(1)
  await page.getByRole('link', { name: '设置', exact: true }).click()
  await page.getByRole('radio', { name: '深色' }).click()
  await expect(page.locator('html')).toHaveClass('dark')
  expect(await application.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe('dark')
  await page.getByRole('link', { name: '流程', exact: true }).click()
  await page.getByRole('link', { name: /公网地址事件/ }).click()
  await expect(page.locator('.vue-flow')).toHaveCSS('color-scheme', 'dark')
  await expect(page.getByTestId('node-condition').locator('[data-handleid="no"]')).toBeVisible()
  await page.screenshot({ path: 'debug/tmpfile-AI-editor-dark.png' })

  callbackStatus = 503
  await application.evaluate((_, value) => {
    const state = globalThis as typeof globalThis & { fixtureIp: string }
    state.fixtureIp = value
  }, '203.0.113.12')
  await page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '运行记录' }).click()
  await page
    .getByRole('link', { name: /公网地址事件.*失败/ })
    .first()
    .click()
  await expect(page.locator('.vue-flow')).toHaveCSS('color-scheme', 'dark')
  await expect(page.locator('.execution-edge')).toHaveCount(4)
  await expect(page.locator('.flow-card.failed')).toHaveCount(1)
  await page.getByRole('button', { name: /HTTP 请求/ }).click()
  await expect(page.locator('.error-box')).toContainText('HTTP 503')
  await page.screenshot({ path: 'debug/tmpfile-AI-run-dark.png' })
  expect(rendererErrors).toEqual([])

  await page.evaluate((id) => window.khooks.enable(id, false), monitor.id)
  await application.close()
  application = await electron.launch(launchOptions)
  const reopened = await application.firstWindow()
  await reopened.getByRole('link', { name: '设置', exact: true }).click()
  await expect(reopened.getByRole('radio', { name: '深色' })).toBeChecked()
  await expect(reopened.locator('html')).toHaveClass('dark')
  expect(await application.evaluate(({ nativeTheme }) => nativeTheme.themeSource)).toBe('dark')
  await reopened.getByRole('radio', { name: '浅色' }).click()
  await expect(reopened.locator('body')).toHaveCSS('background-color', 'rgb(255, 255, 255)')
})
