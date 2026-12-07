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
}

export const player: { current: Player | null } = { current: null }
// handle for scripted visual checks (MABATAKI_SHOT) and devtools
;(window as unknown as { __mabataki: unknown }).__mabataki = { player }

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
  patchModel: (fn, opts) => {
    const m = get().model
    if (!m) return
    const next = fn(structuredClone(m))
    next.updatedAt = Date.now()
    set({ model: next, dirty: true })
    player.current?.refresh(next, !!opts?.structural)
  }
}))
