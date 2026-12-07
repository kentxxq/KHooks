import { contextBridge, ipcRenderer } from 'electron'
import { invocations, type Desktop } from '../shared/ipc'

const listen = (ch: string, fn: (...a: unknown[]) => void) => {
  ipcRenderer.on(ch, fn)
  return () => {
    ipcRenderer.removeListener(ch, fn)
  }
}
contextBridge.exposeInMainWorld('khooks', {
  ...Object.fromEntries(invocations.map((n) => [n, (...a: unknown[]) => ipcRenderer.invoke(`khooks:${n}`, ...a)])),
  subscribe: (cb: () => void) => listen('khooks:changed', () => cb()),
  onNavigate: (cb: (path: string) => void) => listen('khooks:navigate', (_e, p) => cb(p as string))
} as unknown as Desktop)
