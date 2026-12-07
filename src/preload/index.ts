import { contextBridge, ipcRenderer } from 'electron'

const api = {
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    set: (patch: unknown) => ipcRenderer.invoke('settings:set', patch)
  },
  keys: {
    set: (p: string, key: string) => ipcRenderer.invoke('keys:set', p, key),
    test: (p: string) => ipcRenderer.invoke('keys:test', p)
  },
  ai: {
    analyze: (b64: string, mime: string) => ipcRenderer.invoke('ai:analyze', b64, mime),
    edit: (b64: string, mime: string, kind: string, expr?: string, aspect?: string, extra?: string[]) =>
      ipcRenderer.invoke('ai:edit', b64, mime, kind, expr, aspect, extra),
    assist: (req: string, rig: string, layers: string) => ipcRenderer.invoke('ai:assist', req, rig, layers)
  },
  models: {
    list: () => ipcRenderer.invoke('models:list'),
    read: (id: string) => ipcRenderer.invoke('models:read', id),
    write: (id: string, json: string, files: Record<string, Uint8Array>) => ipcRenderer.invoke('models:write', id, json, files),
    remove: (id: string) => ipcRenderer.invoke('models:delete', id)
  },
  dialog: {
    openImage: () => ipcRenderer.invoke('dialog:openImage'),
    save: (name: string, bytes: Uint8Array, ext: string) => ipcRenderer.invoke('dialog:save', name, bytes, ext)
  },
  live: {
    status: () => ipcRenderer.invoke('live:status'),
    setModel: (id: string | null) => ipcRenderer.invoke('live:setModel', id),
    pose: (msg: string) => ipcRenderer.send('live:pose', msg),
    openOverlay: (id: string) => ipcRenderer.invoke('overlay:open', id),
    closeOverlay: () => ipcRenderer.invoke('overlay:close')
  },
  media: {
    askCamera: () => ipcRenderer.invoke('media:askCamera'),
    askMic: () => ipcRenderer.invoke('media:askMic')
  },
  sample: () => ipcRenderer.invoke('sample:bytes'),
  cursor: (): Promise<{ x: number; y: number; w: number; h: number } | null> => ipcRenderer.invoke('cursor'),
  openExternal: (url: string) => ipcRenderer.invoke('shell:open', url),
  on: (channel: 'hotkey' | 'pose' | 'overlay:closed', fn: (...args: unknown[]) => void) => {
    const h = (_e: unknown, ...args: unknown[]) => fn(...args)
    ipcRenderer.on(channel, h)
    return () => ipcRenderer.removeListener(channel, h)
  },
  platform: process.platform
}

contextBridge.exposeInMainWorld('mb', api)
export type MbApi = typeof api
