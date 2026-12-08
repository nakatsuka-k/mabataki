import { create } from 'zustand'
import type { MbModel } from './engine/types'
import type { Player } from './engine/player'

export interface Settings {
  analysisProvider: 'anthropic' | 'gemini'
  imageProvider: 'gemini' | 'openai'
  models: { anthropic: string; geminiText: string; geminiImage: string; openaiImage: string }
  outputPort: number
  cameraId: string
  micId: string
  mirror: boolean
  globalHotkeys: boolean
  onboarded: boolean
  idleMode?: 'mouse' | 'auto' | 'off'
  frame?: 'full' | 'bust' | 'face'
  rightsOk?: boolean
  lang?: '' | 'ja' | 'en'
}

export type KeyStatus = Record<'anthropic' | 'gemini' | 'openai', { set: boolean; hint: string }>
export interface ModelSummary {
  id: string
  name: string
  updatedAt: number
  thumbnail?: string
  layers: number
}

export type Mode = 'layers' | 'motion' | 'live'
export type CanvasBg = 'dark' | 'checker' | 'light' | 'ink' | 'green' | 'blue'

interface State {
  view: 'home' | 'create' | 'studio'
  settings: Settings | null
  keys: KeyStatus | null
  platform: string
  version: string
  models: ModelSummary[]
  model: MbModel | null
  modelId: string | null
  dirty: boolean
  /** Blobs created since the last save, keyed by relative path in the model folder. */
  pending: Record<string, Blob>
  createFile: { blob: Blob; name: string } | null
  mode: Mode
  selected: string | null
  showRig: boolean
  bg: CanvasBg
  settingsOpen: boolean | string
  paletteOpen: boolean
  toast: { text: string; err?: boolean; id: number } | null
  camOn: boolean
  micOn: boolean
  hopping: boolean
  activeExpr: string | null
  set: (p: Partial<State>) => void
  notify: (text: string, err?: boolean) => void
  patchModel: (fn: (m: MbModel) => MbModel, opts?: { structural?: boolean }) => void
  /** Undo / redo of model edits (slider drags within a moment count as one step). */
  canUndo: boolean
  canRedo: boolean
  undo: () => void
  redo: () => void
}

const hist = { id: null as string | null, past: [] as MbModel[], future: [] as MbModel[], last: 0 }

export const player: { current: Player | null } = { current: null }
// handle for scripted visual checks (MABATAKI_SHOT) and devtools

export const useApp = create<State>((set, get) => ({
  view: 'home',
  settings: null,
  keys: null,
  platform: 'darwin',
  version: '',
  models: [],
  model: null,
  modelId: null,
  dirty: false,
  pending: {},
  createFile: null,
  mode: 'motion',
  selected: null,
  showRig: false,
  bg: 'dark',
  settingsOpen: false,
  paletteOpen: false,
  toast: null,
  camOn: false,
  micOn: false,
  hopping: false,
  activeExpr: null,
  set: (p) => set(p),
  notify: (text, err) => {
    const id = Date.now()
    set({ toast: { text, err, id } })
    setTimeout(() => {
      if (get().toast?.id === id) set({ toast: null })
    }, err ? 6000 : 2600)
  },
  canUndo: false,
  canRedo: false,
  patchModel: (fn, opts) => {
    const m = get().model
    if (!m) return
    if (hist.id !== get().modelId) Object.assign(hist, { id: get().modelId, past: [], future: [], last: 0 })
    const now = Date.now()
    if (now - hist.last > 600) {
      hist.past.push(m)
      if (hist.past.length > 60) hist.past.shift()
    }
    hist.last = now
    hist.future = []
    const next = fn(structuredClone(m))
    next.updatedAt = now
    set({ model: next, dirty: true, canUndo: true, canRedo: false })
    player.current?.refresh(next, !!opts?.structural)
  },
  undo: () => {
    const m = get().model
    if (!m || hist.id !== get().modelId || !hist.past.length) return
    const prev = hist.past.pop()!
    hist.future.push(m)
    hist.last = 0
    set({ model: prev, dirty: true, canUndo: hist.past.length > 0, canRedo: true })
    player.current?.refresh(prev, true)
  },
  redo: () => {
    const m = get().model
    if (!m || hist.id !== get().modelId || !hist.future.length) return
    const next = hist.future.pop()!
    hist.past.push(m)
    hist.last = 0
    set({ model: next, dirty: true, canUndo: true, canRedo: hist.future.length > 0 })
    player.current?.refresh(next, true)
  }
}))

;(window as unknown as { __mabataki: object }).__mabataki = { ...(window as unknown as { __mabataki?: object }).__mabataki, player, useApp }
