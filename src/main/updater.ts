import { Notification } from 'electron'
import { autoUpdater } from 'electron-updater'
import type { Update } from '../shared/ipc'

const checkIntervalMs = 10 * 60 * 1000
const busyStates = new Set<Update['state']>(['checking', 'downloading', 'downloaded', 'installing'])
const errorMessages: Partial<Record<Update['state'], string>> = {
  checking: '无法检查更新，请检查网络后重试',
  downloading: '无法下载更新，请检查网络后重试',
  installing: '无法启动更新安装程序'
}

export function createUpdater(options: {
  packaged: boolean
  iconPath: string
  isAutoCheckEnabled: () => boolean
  isDraining: () => boolean
  onChange: () => void
  onOpenSettings: () => void
}) {
  let current: Update = { state: options.packaged ? 'idle' : 'disabled' }
  let timer: ReturnType<typeof setInterval> | undefined
  let progressNotifiedAt = 0
  let notifiedVersion: string | undefined
  let pendingInstall = false
  let background = false

  const setState = (value: Update) => {
    current = value
    options.onChange()
  }
  const install = (version?: string) => {
    pendingInstall = false
    setState({ state: 'installing', version })
    // 关闭静默参数，使用 oneClick 原生安装进度条窗口并自动重启新版，避免退出后长时间无画面。
    autoUpdater.quitAndInstall(false, true)
  }
  const runBackgroundCheck = () => {
    if (!options.packaged || !options.isAutoCheckEnabled() || options.isDraining() || busyStates.has(current.state))
      return
    background = true
    autoUpdater.autoDownload = true
    void autoUpdater.checkForUpdates().catch(() => {})
  }
  const stop = () => {
    if (!timer) return
    clearInterval(timer)
    timer = undefined
  }
  const syncSchedule = (checkNow = false) => {
    if (!options.packaged) return
    stop()
    const enabled = options.isAutoCheckEnabled()
    autoUpdater.autoDownload = enabled
    if (!enabled) return
    timer = setInterval(runBackgroundCheck, checkIntervalMs)
    if (checkNow) runBackgroundCheck()
  }

  const configure = () => {
    if (!options.packaged) return
    Object.assign(autoUpdater, {
      autoDownload: options.isAutoCheckEnabled(),
      autoInstallOnAppQuit: false,
      autoRunAppAfterInstall: true,
      allowPrerelease: false
    })
    autoUpdater
      .on('checking-for-update', () => setState({ state: 'checking' }))
      .on('update-available', (info) => {
        progressNotifiedAt = 0
        setState(
          autoUpdater.autoDownload
            ? { state: 'downloading', version: info.version, percent: 0 }
            : { state: 'available', version: info.version }
        )
      })
      .on('update-not-available', () => {
        background = false
        setState({ state: 'current' })
      })
      .on('download-progress', (p) => {
        const now = Date.now()
        if (p.percent < 100 && now - progressNotifiedAt < 250) return
        progressNotifiedAt = now
        setState({ ...current, state: 'downloading', percent: p.percent })
      })
      .on('update-downloaded', (info) => {
        background = false
        setState({ state: 'downloaded', version: info.version, percent: 100 })
        if (pendingInstall && !options.isDraining()) return install(info.version)
        if (notifiedVersion === info.version || !Notification.isSupported()) return
        notifiedVersion = info.version
        const n = new Notification({
          title: `发现新版本 v${info.version}`,
          body: '更新已下载完成，点击前往设置页立即更新',
          icon: options.iconPath
        })
        n.on('click', () => options.onOpenSettings())
        n.show()
      })
      .on('error', (cause: Error & { code?: string }) => {
        pendingInstall = false
        if (background) {
          background = false
          console.error('后台检查或预下载更新失败', cause)
          if (current.state !== 'downloaded') setState({ state: 'idle' })
          return
        }
        if (
          cause.code === 'ERR_UPDATER_NO_PUBLISHED_VERSIONS' ||
          (cause.code === 'ERR_XML_MISSED_ELEMENT' && cause.message === 'No published versions on GitHub')
        )
          return setState({ state: 'unpublished' })
        setState({
          state: 'error',
          error:
            cause.code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND'
              ? '正式版本缺少更新文件'
              : (errorMessages[current.state] ?? '更新失败')
        })
      })
    syncSchedule(true)
  }

  const handleAction = async (action: 'check' | 'apply'): Promise<Update> => {
    if (!options.packaged || current.state === 'installing') return current
    if (action === 'check') {
      if (current.state === 'downloaded' || current.state === 'downloading') return current
      background = false
      autoUpdater.autoDownload = options.isAutoCheckEnabled()
      await autoUpdater.checkForUpdates().catch(() => {})
      return current
    }
    if (current.state === 'downloaded') {
      install(current.version)
      return current
    }
    if (current.state !== 'downloading' && current.state !== 'available') return current
    background = false
    pendingInstall = true
    if (current.state === 'downloading') return current
    const version = current.version
    progressNotifiedAt = 0
    setState({ ...current, state: 'downloading', percent: 0 })
    const files = await autoUpdater.downloadUpdate().catch(() => undefined)
    if (!files?.length || options.isDraining()) pendingInstall = false
    else if (pendingInstall) install(version)
    return current
  }

  return {
    get state() {
      return current
    },
    configure,
    syncSchedule,
    handleAction,
    stop
  }
}
