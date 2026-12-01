import { Notification } from 'electron'
import { autoUpdater } from 'electron-updater'
import type { Update } from '../shared/ipc'

const checkIntervalMs = 10 * 60 * 1000

export class AppUpdater {
  private current: Update
  private timer: ReturnType<typeof setInterval> | undefined
  private progressNotifiedAt = 0
  private notifiedVersion: string | undefined
  private pendingInstall = false
  private background = false

  constructor(
    private readonly options: {
      packaged: boolean
      iconPath: string
      isAutoCheckEnabled: () => boolean
      isDraining: () => boolean
      onChange: () => void
      onOpenSettings: () => void
    }
  ) {
    this.current = { state: options.packaged ? 'idle' : 'disabled' }
  }

  get state(): Update {
    return this.current
  }

  private setState(value: Update): void {
    this.current = value
    this.options.onChange()
  }

  private install(version?: string): void {
    this.pendingInstall = false
    this.setState({ state: 'installing', version })
    // 关闭静默参数，使用 oneClick 原生安装进度条窗口并自动重启新版，避免退出后长时间无画面。
    autoUpdater.quitAndInstall(false, true)
  }

  private notifyDownloaded(version: string): void {
    if (this.notifiedVersion === version || !Notification.isSupported()) return
    this.notifiedVersion = version
    const notification = new Notification({
      title: `发现新版本 v${version}`,
      body: '更新已下载完成，点击前往设置页立即更新',
      icon: this.options.iconPath
    })
    notification.on('click', () => this.options.onOpenSettings())
    notification.show()
  }

  private reportError(cause: Error & { code?: string }): void {
    this.pendingInstall = false
    if (this.background) {
      this.background = false
      console.error('后台检查或预下载更新失败', cause)
      if (this.current.state !== 'downloaded') this.setState({ state: 'idle' })
      return
    }
    if (
      cause.code === 'ERR_UPDATER_NO_PUBLISHED_VERSIONS' ||
      (cause.code === 'ERR_XML_MISSED_ELEMENT' && cause.message === 'No published versions on GitHub')
    ) {
      this.setState({ state: 'unpublished' })
    } else {
      const messages: Partial<Record<Update['state'], string>> = {
        checking: '无法检查更新，请检查网络后重试',
        downloading: '无法下载更新，请检查网络后重试',
        installing: '无法启动更新安装程序'
      }
      const error =
        cause.code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND'
          ? '正式版本缺少更新文件'
          : (messages[this.current.state] ?? '更新失败')
      this.setState({ state: 'error', error })
    }
  }

  private runBackgroundCheck(): void {
    if (!this.options.packaged || !this.options.isAutoCheckEnabled() || this.options.isDraining()) return
    if (
      this.current.state === 'checking' ||
      this.current.state === 'downloading' ||
      this.current.state === 'downloaded' ||
      this.current.state === 'installing'
    ) {
      return
    }
    this.background = true
    autoUpdater.autoDownload = true
    void autoUpdater.checkForUpdates().catch(() => {})
  }

  syncSchedule(checkNow = false): void {
    if (!this.options.packaged) return
    this.stop()
    const enabled = this.options.isAutoCheckEnabled()
    autoUpdater.autoDownload = enabled
    if (!enabled) return
    this.timer = setInterval(() => this.runBackgroundCheck(), checkIntervalMs)
    if (checkNow) this.runBackgroundCheck()
  }

  configure(): void {
    if (!this.options.packaged) return
    autoUpdater.autoDownload = this.options.isAutoCheckEnabled()
    autoUpdater.autoInstallOnAppQuit = false
    autoUpdater.autoRunAppAfterInstall = true
    autoUpdater.allowPrerelease = false
    autoUpdater.on('checking-for-update', () => this.setState({ state: 'checking' }))
    autoUpdater.on('update-available', (info) => {
      this.progressNotifiedAt = 0
      if (autoUpdater.autoDownload) {
        this.setState({ state: 'downloading', version: info.version, percent: 0 })
      } else {
        this.setState({ state: 'available', version: info.version })
      }
    })
    autoUpdater.on('update-not-available', () => {
      this.background = false
      this.setState({ state: 'current' })
    })
    autoUpdater.on('download-progress', (progress) => {
      const now = Date.now()
      if (progress.percent < 100 && now - this.progressNotifiedAt < 250) return
      this.progressNotifiedAt = now
      this.setState({ ...this.current, state: 'downloading', percent: progress.percent })
    })
    autoUpdater.on('update-downloaded', (info) => {
      this.background = false
      this.setState({ state: 'downloaded', version: info.version, percent: 100 })
      if (this.pendingInstall && !this.options.isDraining()) {
        this.install(info.version)
        return
      }
      this.notifyDownloaded(info.version)
    })
    autoUpdater.on('error', (cause) => this.reportError(cause))
    this.syncSchedule(true)
  }

  async handleAction(action: 'check' | 'apply'): Promise<Update> {
    if (!this.options.packaged || this.current.state === 'installing') return this.current
    switch (action) {
      case 'check':
        if (this.current.state === 'downloaded' || this.current.state === 'downloading') return this.current
        this.background = false
        autoUpdater.autoDownload = this.options.isAutoCheckEnabled()
        await autoUpdater.checkForUpdates().catch(() => {})
        break
      case 'apply': {
        if (this.current.state === 'downloaded') {
          this.install(this.current.version)
          return this.current
        }
        if (this.current.state === 'downloading') {
          this.background = false
          this.pendingInstall = true
          return this.current
        }
        if (this.current.state !== 'available') return this.current
        const version = this.current.version
        this.background = false
        this.pendingInstall = true
        this.progressNotifiedAt = 0
        this.setState({ ...this.current, state: 'downloading', percent: 0 })
        const files = await autoUpdater.downloadUpdate().catch(() => undefined)
        if (!files?.length || this.options.isDraining()) {
          this.pendingInstall = false
          return this.current
        }
        if (this.pendingInstall) this.install(version)
        break
      }
    }
    return this.current
  }

  stop(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = undefined
  }
}
