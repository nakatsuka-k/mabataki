import { app, safeStorage } from 'electron'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type Provider = 'anthropic' | 'gemini' | 'openai'

export interface Settings {
  analysisProvider: 'anthropic' | 'gemini'
  imageProvider: 'gemini' | 'openai'
  models: {
    anthropic: string
    geminiText: string
    geminiImage: string
    openaiImage: string
  }
  outputPort: number
  cameraId: string
  micId: string
  mirror: boolean
  globalHotkeys: boolean
  onboarded: boolean
  /** without a camera: 'mouse' = look at the desktop cursor, 'auto' = act on its own (おまかせ), 'off' = still */
  idleMode: 'mouse' | 'auto' | 'off'
  frame: 'full' | 'bust' | 'face'
  rightsOk: boolean
  /** UI language; '' = follow the system */
  lang: '' | 'ja' | 'en'
}

export const defaultSettings: Settings = {
  analysisProvider: 'anthropic',
  imageProvider: 'gemini',
  models: {
    anthropic: 'claude-haiku-5-5',
    geminiText: 'gemini-3.5-flash',
    geminiImage: 'gemini-3.1-flash-image',
    openaiImage: 'gpt-image-2'
  },
  outputPort: 47815,
  cameraId: '',
  micId: '',
  mirror: true,
  globalHotkeys: true,
  onboarded: false,
  idleMode: 'mouse',
  frame: 'full',
  rightsOk: false,
  lang: ''
}

export const dataDir = () => {
  const d = app.getPath('userData')
  mkdirSync(d, { recursive: true })
  return d
}

const settingsPath = () => join(dataDir(), 'settings.json')
const secretsPath = () => join(dataDir(), 'secrets.bin')

export function loadSettings(): Settings {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(), 'utf8'))
    return { ...defaultSettings, ...raw, models: { ...defaultSettings.models, ...(raw.models ?? {}) } }
  } catch {
    return { ...defaultSettings }
  }
}

export function saveSettings(s: Settings) {
  writeFileSync(settingsPath(), JSON.stringify(s, null, 2))
}

// API keys never leave the main process. They are encrypted with the OS keychain (safeStorage).
function readSecrets(): Record<string, string> {
  if (!existsSync(secretsPath())) return {}
  try {
    const buf = readFileSync(secretsPath())
    const json = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : buf.toString('utf8')
    return JSON.parse(json)
  } catch {
    return {}
  }
}

function writeSecrets(s: Record<string, string>) {
  const json = JSON.stringify(s)
  const buf = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(json) : Buffer.from(json, 'utf8')
  writeFileSync(secretsPath(), buf, { mode: 0o600 })
}

export function getKey(p: Provider): string {
  const env = { anthropic: 'ANTHROPIC_API_KEY', gemini: 'GEMINI_API_KEY', openai: 'OPENAI_API_KEY' }[p]
  return readSecrets()[p] || process.env[env] || ''
}

export function setKey(p: Provider, key: string) {
  const s = readSecrets()
  if (key) s[p] = key.trim()
  else delete s[p]
  writeSecrets(s)
}

/** Which providers have a key, plus a masked hint for the UI. */
export function keyStatus() {
  const out: Record<Provider, { set: boolean; hint: string }> = {} as never
  for (const p of ['anthropic', 'gemini', 'openai'] as Provider[]) {
    const k = getKey(p)
    out[p] = { set: !!k, hint: k ? `${k.slice(0, 4)}…${k.slice(-4)}` : '' }
  }
  return out
}
