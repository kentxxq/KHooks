import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  Notification,
  powerMonitor,
  safeStorage,
  shell,
  Tray
} from 'electron'
import { mkdirSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { reviseWithDebug } from './ai-debug'
import { Engine } from './engine'
import { generateGraph, testAiService, type Fetch } from './network'
import { Storage } from './storage'
import { createUpdater } from './updater'
import { parseSchema } from './utils'
import { WindowsEvents } from './windows-events'
import { startWorkflowCli } from './workflow-cli'
import { parseRunnableGraph, Workflows } from './workflows'
import {
  appUserModelId,
  developmentAppUserModelId,
  developmentProductName,
  productName,
  releaseLinks,
  windowsDevelopmentRuntimePrefix
} from '../shared/app-identity'
import type { Desktop, Invocation, Theme } from '../shared/ipc'
import { graphSchema, idSchema, parseHttpUrl } from '../shared/workflow'
import developmentIconPath from '../../resources/icon-dev.png?asset'
import productionIconPath from '../../resources/icon.png?asset'

const dev = !app.isPackaged
const iconPath = dev ? developmentIconPath : productionIconPath
const appTitle = dev ? developmentProductName : productName
const win = process.platform === 'win32'
const brandedDev = dev && win && basename(dirname(process.execPath)).startsWith(windowsDevelopmentRuntimePrefix)
const toastActivator = '{975DC2E3-03CD-45F9-8722-5F84033FB290}'
const reqProfile = app.commandLine.getSwitchValue('user-data-dir')
const profile = reqProfile ? resolve(reqProfile) : dev ? join(app.getPath('appData'), appTitle) : undefined

if (profile) {
  mkdirSync(profile, { recursive: true })
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
}
if (win) {
  app.setAppUserModelId(dev ? developmentAppUserModelId : appUserModelId)
  if (brandedDev) app.setToastActivatorCLSID(toastActivator)
}

const winBg: Record<Theme, string> = { light: '#ffffff', dark: '#0f172a' }
const overlay = (theme: Theme) => ({
  color: '#00000000',
  symbolColor: theme === 'dark' ? '#e2e8f0' : '#334155',
  height: 51
})
let window: BrowserWindow | undefined
let tray: Tray | undefined
let quitting = false
let draining = false
let workflowCli: Promise<(() => Promise<void>) | undefined> | undefined
const send = (ch: string, ...args: unknown[]) => {
  if (window && !window.isDestroyed()) window.webContents.send(ch, ...args)
}
const notify = () => send('khooks:changed')
const store = new Storage(join(app.getPath('userData'), 'khooks.json'), notify, console.error)
const updater = createUpdater({
  packaged: app.isPackaged,
  iconPath,
  isAutoCheckEnabled: () => store.state.autoCheckUpdate,
  isDraining: () => draining,
  onChange: notify,
  onOpenSettings: () => openWindow('/settings')
})
const fetcher: Fetch = (url, init) => net.fetch(String(url), init)
const secretStorage = () => {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('系统密钥存储不可用')
  return safeStorage
}
const decryptAiKey = (k: string) => secretStorage().decryptString(Buffer.from(k, 'base64'))
function getAiOptions() {
  const { url, model, encryptedKey } = store.state.ai
  if (!url || !model || !encryptedKey) throw new Error('请先在设置中填写 AI 服务地址、模型和密钥')
  return { url, model, key: decryptAiKey(encryptedKey) }
}

const engine = new Engine(
  store,
  fetcher,
  console.error,
  (title, body) => {
    if (win && dev && !brandedDev) throw new Error('请通过项目的开发命令启动 KHooks 后再发送 Windows 通知')
    if (!Notification.isSupported()) throw new Error('系统通知不可用')
    new Notification({ title, body, icon: iconPath }).show()
  },
  getAiOptions,
  win
    ? new WindowsEvents(
        join(
          dev
            ? join(app.getAppPath(), 'debug', 'tmpfile-AI-windows-events')
            : join(process.resourcesPath, 'windows-events'),
          'WindowsEvents.exe'
        ),
        console.error
      )
    : undefined
)
const workflows = new Workflows(store, engine)
const loginArgs = ['--hidden']

function prepareWindowsNotifications(): void {
  if (!win || (dev && !brandedDev)) return
  if (brandedDev) {
    const shortcut = join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${appTitle}.lnk`)
    const options = {
      target: process.execPath,
      cwd: dirname(process.execPath),
      args: `"${app.getAppPath()}"`,
      icon: process.execPath,
      iconIndex: 0,
      description: appTitle,
      appUserModelId: developmentAppUserModelId,
      toastActivatorClsid: toastActivator
    }
    try {
      let existing: Electron.ShortcutDetails | undefined
      try {
        existing = shell.readShortcutLink(shortcut)
      } catch {
        /* 首次启动时尚未创建快捷方式 */
      }
      if (
        (['target', 'cwd', 'args', 'icon', 'appUserModelId'] as const).some((k) => existing?.[k] !== options[k]) ||
        existing?.toastActivatorClsid?.toUpperCase() !== options.toastActivatorClsid
      ) {
        mkdirSync(dirname(shortcut), { recursive: true })
        if (!shell.writeShortcutLink(shortcut, options)) throw new Error('无法注册开发版通知快捷方式')
      }
    } catch (cause) {
      console.error(cause)
    }
  }
  Notification.isSupported()
}

function openWindow(routePath?: string): void {
  if (window) {
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
    if (routePath) send('khooks:navigate', routePath)
    return
  }
  const main = new BrowserWindow({
    title: appTitle,
    width: 1440,
    height: 900,
    minWidth: 980,
    minHeight: 660,
    show: false,
    backgroundColor: winBg[store.state.theme],
    icon: iconPath,
    titleBarStyle: 'hidden',
    ...(win ? { titleBarOverlay: overlay(store.state.theme) } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  })
  window = main
  main.on('page-title-updated', (e) => e.preventDefault())
  main.once('ready-to-show', () => main.show())
  if (routePath) main.webContents.once('did-finish-load', () => send('khooks:navigate', routePath))
  main.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  main.webContents.on('will-navigate', (e) => e.preventDefault())
  main.on('close', (e) => {
    if (!quitting) {
      e.preventDefault()
      main.hide()
    }
  })
  main.on('closed', () => {
    window = undefined
  })
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (dev && devUrl) void main.loadURL(devUrl)
  else void main.loadFile(join(__dirname, '../renderer/index.html'))
}

async function quit(): Promise<void> {
  if (draining) return
  draining = true
  updater.stop()
  await (await workflowCli)?.().catch(console.error)
  engine.shutdown()
  await engine.drain()
  quitting = true
  tray?.destroy()
  app.quit()
}

function registerIpc(): void {
  const aiInput = z.strictObject({
    aiUrl: z.string().max(1000),
    aiModel: z.string().trim().max(200),
    aiKey: z.string().max(4000).optional()
  })
  const settingsInput = aiInput.extend({ login: z.boolean() })
  const aiPrompt = z.string().trim().min(1).max(8000)
  const aiDraft = graphSchema.extend({ name: z.string().max(100) })
  const jsonRecord = z.record(z.string(), z.json())

  const handlers: Omit<Desktop, 'subscribe' | 'onNavigate'> = {
    snapshot: async () => ({
      workflows: store.state.workflows,
      runs: store.state.runs,
      settings: {
        login: app.isPackaged && app.getLoginItemSettings({ args: loginArgs }).openAtLogin,
        autoCheckUpdate: store.state.autoCheckUpdate,
        aiUrl: store.state.ai.url,
        aiModel: store.state.ai.model,
        hasAiKey: Boolean(store.state.ai.encryptedKey),
        theme: store.state.theme
      },
      update: updater.state,
      version: app.getVersion()
    }),
    save: (flow) => workflows.save(flow),
    getWorkflow: async (id) => workflows.get(idSchema.parse(id)),
    remove: (id) => engine.remove(idSchema.parse(id)),
    enable: (id, enabled) => engine.enable(idSchema.parse(id), z.boolean().parse(enabled)),
    run: (id, draft, inputs, entryNodeId) =>
      engine.run(
        idSchema.parse(id),
        draft,
        draft === undefined ? 'saved' : 'preview',
        inputs === undefined ? {} : jsonRecord.parse(inputs),
        idSchema.optional().parse(entryNodeId),
        false
      ),
    pickPath: async (input) => {
      const target = z.enum(['file', 'directory', 'write']).parse(input)
      if (!window) return
      return target === 'write'
        ? (await dialog.showSaveDialog(window, { title: '选择写入路径' })).filePath
        : (await dialog.showOpenDialog(window, { properties: [target === 'file' ? 'openFile' : 'openDirectory'] }))
            .filePaths[0]
    },
    settings: async (input) => {
      const { login, aiUrl, aiModel, aiKey } = parseSchema(settingsInput, input, '设置无效：')
      const url = aiUrl.trim() ? parseHttpUrl(aiUrl.trim()).toString() : ''
      const encrypted =
        aiKey === undefined ? undefined : aiKey ? secretStorage().encryptString(aiKey).toString('base64') : ''
      await store.change((s) => {
        s.ai = { url, model: aiModel, encryptedKey: encrypted ?? (s.ai.url === url ? s.ai.encryptedKey : '') }
      })
      if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: login, args: loginArgs })
      notify()
    },
    setTheme: async (value) => {
      const theme = z.enum(['light', 'dark']).parse(value)
      await store.change((s) => {
        s.theme = theme
      })
      nativeTheme.themeSource = store.state.theme
      window?.setBackgroundColor(winBg[store.state.theme])
      if (win) window?.setTitleBarOverlay(overlay(store.state.theme))
    },
    setAutoCheckUpdate: async (value) => {
      const enabled = z.boolean().parse(value)
      await store.change((s) => {
        s.autoCheckUpdate = enabled
      })
      updater.syncSchedule(enabled)
      notify()
    },
    testAi: async (input) => {
      const { aiUrl, aiModel, aiKey } = aiInput.parse(input)
      if (!aiUrl.trim() || !aiModel) throw new Error('请填写 AI 服务地址和模型')
      const url = parseHttpUrl(aiUrl.trim()).toString()
      const saved = store.state.ai
      const key = aiKey || (saved.url === url && saved.encryptedKey ? decryptAiKey(saved.encryptedKey) : '')
      if (!key) throw new Error('请填写 API 密钥')
      await testAiService({ url, model: aiModel, key }, fetcher)
    },
    generate: async (value) =>
      workflows.createFromGraph(await generateGraph(getAiOptions(), aiPrompt.parse(value), fetcher)),
    revise: async (value, draft) =>
      parseRunnableGraph(
        await generateGraph(
          getAiOptions(),
          aiPrompt.parse(value),
          fetcher,
          parseSchema(aiDraft, draft, '当前草稿格式无效：')
        )
      ),
    reviseWithDebug: async (id, draft, expectation, inputs, entryNodeId) =>
      reviseWithDebug(
        engine,
        getAiOptions(),
        fetcher,
        idSchema.parse(id),
        parseSchema(aiDraft, draft, '当前草稿格式无效：'),
        aiPrompt.parse(expectation),
        jsonRecord.parse(inputs),
        idSchema.parse(entryNodeId)
      ),
    update: (action) => updater.handleAction(action),
    openExternal: async (target) => shell.openExternal(releaseLinks[z.enum(['releases', 'changelog']).parse(target)])
  }

  for (const [ch, handler] of Object.entries(handlers) as [Invocation, (...args: unknown[]) => unknown][]) {
    ipcMain.handle(`khooks:${ch}`, (event, ...args) => {
      if (event.sender !== window?.webContents || event.senderFrame !== window?.webContents.mainFrame || draining)
        throw new Error('应用当前无法处理此请求')
      return handler(...args)
    })
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  const reopen = () => {
    if (tray && !draining) openWindow()
  }
  app.on('second-instance', reopen)
  app.on('activate', reopen)
  app.on('before-quit', (e) => {
    if (quitting || !tray) return
    e.preventDefault()
    void quit()
  })
  void app
    .whenReady()
    .then(async () => {
      Menu.setApplicationMenu(null)
      await store.open()
      prepareWindowsNotifications()
      nativeTheme.themeSource = store.state.theme
      registerIpc()
      tray = new Tray(nativeImage.createFromPath(iconPath))
      tray.setToolTip(appTitle)
      tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: '打开', click: () => openWindow() },
          { type: 'separator' },
          { label: '退出', click: () => void quit() }
        ])
      )
      tray.on('double-click', () => openWindow())
      if (!process.argv.includes('--hidden')) openWindow()
      powerMonitor.on('suspend', () => engine.stop())
      powerMonitor.on('resume', () => {
        if (!draining) engine.start()
      })
      engine.start()
      workflowCli = startWorkflowCli(app.getPath('userData'), workflows, console.error).catch((cause: unknown) => {
        console.error('无法启动工作流 CLI', cause)
        return undefined
      })
      updater.configure()
    })
    .catch(() => {
      dialog.showErrorBox(appTitle, '无法打开本地数据或启动应用。')
      app.exit(1)
    })
}
