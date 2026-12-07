import { app, BrowserWindow, dialog, globalShortcut, ipcMain, net, protocol, screen, shell, systemPreferences } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { analyze, assist, editImage, expressionPrompt, IMAGE_PROMPTS, testKey } from './ai'
import { partPrompt, type KeyColour } from './prompts'
import { deleteModel, listModels, modelDir, readModel, writeModel } from './models'
import { OutputServer } from './server'
import { keyStatus, loadSettings, saveSettings, setKey, type Provider, type Settings } from './store'

const isDev = !!process.env.ELECTRON_RENDERER_URL
// Headless screenshot mode for CI/visual checks: MABATAKI_SHOT=<dir> runs a scripted tour and exits.
const shotDir = process.env.MABATAKI_SHOT
if (shotDir) app.setPath('userData', join(shotDir, 'userdata'))
const rendererDir = join(__dirname, '../renderer')
let main: BrowserWindow | null = null
let overlay: BrowserWindow | null = null
const server = new OutputServer(rendererDir, isDev ? process.env.ELECTRON_RENDERER_URL : undefined)

protocol.registerSchemesAsPrivileged([
  { scheme: 'mbfile', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }
])

function loadPage(win: BrowserWindow, page: 'index' | 'stage', query = '') {
  if (isDev) win.loadURL(`${process.env.ELECTRON_RENDERER_URL}/${page}.html${query}`)
  else win.loadFile(join(rendererDir, `${page}.html`), { search: query.replace(/^\?/, '') })
}

function createMain() {
  const isMac = process.platform === 'darwin'
  main = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 680,
    show: false,
    backgroundColor: '#111113',
    title: 'Mabataki',
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    trafficLightPosition: { x: 16, y: 14 },
    titleBarOverlay: isMac ? undefined : { color: '#111113', symbolColor: '#a1a1aa', height: 44 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      sandbox: false,
      contextIsolation: true,
      backgroundThrottling: false
    }
  })
  if (shotDir) main.webContents.once('did-finish-load', () => runShots(main!, shotDir))
  else main.once('ready-to-show', () => main?.show())
  main.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })
  loadPage(main, 'index')
  main.on('closed', () => {
    main = null
    overlay?.close()
  })
}

async function runShots(win: BrowserWindow, dir: string) {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const snap = async (name: string) => writeFileSync(join(dir, `${name}.png`), (await win.webContents.capturePage()).toPNG())
  const js = (code: string) => win.webContents.executeJavaScript(code, true)
  const click = (text: string) =>
    js(`(() => { const b = [...document.querySelectorAll('button')].find((e) => e.textContent.includes(${JSON.stringify(text)})); b?.click(); return !!b })()`)
  try {
    await wait(1500)
    await snap('01-home')
    for (const step of (process.env.MABATAKI_SHOT_STEPS ?? '').split('|').filter(Boolean)) {
      // kind:arg:name — arg may itself contain ':' (JS), so split on the first and last ':'
      const a = step.indexOf(':')
      const b = step.lastIndexOf(':')
      const kind = step.slice(0, a)
      const arg = b > a ? step.slice(a + 1, b) : step.slice(a + 1)
      const name = b > a ? step.slice(b + 1) : ''
      if (kind === 'click') await click(arg)
      else if (kind === 'js') await js(`${arg};0`)
      else if (kind === 'file') {
        // open an illustration as if dropped on the home screen
        const b64 = readFileSync(arg).toString('base64')
        await js(`window.__mabataki.open(${JSON.stringify(arg.split('/').pop())}, ${JSON.stringify(b64)});0`)
      } else if (kind === 'wait') await wait(Number(arg))
      else if (kind === 'burst') {
        // burst:<js>:<name> — run js, then 16 frames 25 ms apart (motion checks: blinks, swaps)
        await js(`${arg};0`)
        for (let f = 0; f < 16; f++) {
          await snap(`${name}-${String(f).padStart(2, '0')}`)
          await wait(25)
        }
        continue
      }
      await wait(1800)
      if (name) await snap(name)
    }
  } catch (e) {
    writeFileSync(join(dir, 'error.txt'), String((e as Error).stack ?? e))
  }
  app.exit(0)
}

function openOverlay(modelId: string) {
  if (overlay) {
    overlay.focus()
    return
  }
  const { workArea } = screen.getPrimaryDisplay()
  overlay = new BrowserWindow({
    width: 520,
    height: 720,
    x: workArea.x + workArea.width - 560,
    y: workArea.y + workArea.height - 760,
    transparent: true,
    frame: false,
    hasShadow: false,
    alwaysOnTop: true,
    resizable: true,
    backgroundColor: '#00000000',
    title: 'Mabataki Overlay',
    webPreferences: { preload: join(__dirname, '../preload/index.cjs'), sandbox: false, contextIsolation: true, backgroundThrottling: false }
  })
  loadPage(overlay, 'stage', `?overlay=1&port=${server.port}&model=${modelId}`)
  overlay.on('closed', () => {
    overlay = null
    main?.webContents.send('overlay:closed')
  })
}

const HOTKEYS: [string, string][] = [
  ['CommandOrControl+Shift+J', 'jump'],
  ['CommandOrControl+Shift+H', 'hop'],
  ['CommandOrControl+Shift+N', 'nod'],
  ['CommandOrControl+Shift+T', 'tilt'],
  ['CommandOrControl+Shift+W', 'wiggle'],
  ['CommandOrControl+Shift+0', 'expr:0'],
  ['CommandOrControl+Shift+1', 'expr:1'],
  ['CommandOrControl+Shift+2', 'expr:2'],
  ['CommandOrControl+Shift+3', 'expr:3'],
  ['CommandOrControl+Shift+4', 'expr:4']
]

function applyHotkeys(s: Settings) {
  globalShortcut.unregisterAll()
  if (!s.globalHotkeys) return
  for (const [acc, action] of HOTKEYS) {
    try {
      globalShortcut.register(acc, () => main?.webContents.send('hotkey', action))
    } catch {}
  }
}

function registerIpc() {
  ipcMain.handle('settings:get', () => ({ settings: loadSettings(), keys: keyStatus(), platform: process.platform, version: app.getVersion() }))
  ipcMain.handle('settings:set', async (_e, patch: Partial<Settings>) => {
    const prev = loadSettings()
    const next = { ...prev, ...patch, models: { ...prev.models, ...(patch.models ?? {}) } }
    saveSettings(next)
    applyHotkeys(next)
    if (next.outputPort !== prev.outputPort) {
      try {
        await server.restart(next.outputPort)
      } catch (e) {
        return { ok: false, error: (e as Error).message }
      }
    }
    return { ok: true, settings: next }
  })
  ipcMain.handle('keys:set', (_e, p: Provider, key: string) => {
    setKey(p, key)
    return keyStatus()
  })
  ipcMain.handle('keys:test', (_e, p: Provider) => testKey(p))

  ipcMain.handle('ai:analyze', (_e, b64: string, mime: string) => analyze(b64, mime))
  // kind "part:<name>" draws one part on a key backdrop; expr then carries the key colour
  ipcMain.handle('ai:edit', (_e, b64: string, mime: string, kind: string, expr?: string, aspect?: string, extra?: string[]) =>
    editImage(
      b64,
      mime,
      kind === 'expression' ? expressionPrompt(expr ?? '') : kind.startsWith('part:') ? partPrompt(kind.slice(5), (expr ?? 'green') as KeyColour) : IMAGE_PROMPTS[kind],
      aspect,
      extra
    )
  )
  ipcMain.handle('ai:assist', (_e, req: string, rig: string, layers: string) => assist(req, rig, layers))

  ipcMain.handle('models:list', () => listModels())
  ipcMain.handle('models:read', (_e, id: string) => readModel(id))
  ipcMain.handle('models:write', (_e, id: string, json: string, files: Record<string, Uint8Array>) => {
    writeModel(id, json, files)
    if (server.onAirModel === id) server.setModel(id)
    return true
  })
  ipcMain.handle('models:delete', (_e, id: string) => deleteModel(id))

  ipcMain.handle('dialog:openImage', async () => {
    const r = await dialog.showOpenDialog(main!, {
      properties: ['openFile'],
      filters: [{ name: '画像 / Mabatakiモデル', extensions: ['png', 'jpg', 'jpeg', 'webp', 'mbtk'] }]
    })
    if (r.canceled || !r.filePaths[0]) return null
    const p = r.filePaths[0]
    return { name: p.split(/[/\\]/).pop(), bytes: readFileSync(p) }
  })
  ipcMain.handle('dialog:save', async (_e, defaultName: string, bytes: Uint8Array, ext: string) => {
    const r = await dialog.showSaveDialog(main!, { defaultPath: defaultName, filters: [{ name: ext.toUpperCase(), extensions: [ext] }] })
    if (r.canceled || !r.filePath) return null
    writeFileSync(r.filePath, bytes)
    shell.showItemInFolder(r.filePath)
    return r.filePath
  })

  ipcMain.handle('live:status', () => ({ port: server.port, clients: server.clientCount, onAir: server.onAirModel, overlay: !!overlay }))
  ipcMain.handle('live:setModel', (_e, id: string | null) => server.setModel(id))
  ipcMain.on('live:pose', (_e, msg: string) => {
    server.lastPose = msg
    server.broadcast(msg)
    overlay?.webContents.send('pose', msg)
  })
  ipcMain.handle('overlay:open', (_e, id: string) => openOverlay(id))
  ipcMain.handle('overlay:close', () => overlay?.close())
  ipcMain.handle('media:askCamera', async () => {
    if (process.platform !== 'darwin') return true
    return systemPreferences.askForMediaAccess('camera')
  })
  ipcMain.handle('media:askMic', async () => {
    if (process.platform !== 'darwin') return true
    return systemPreferences.askForMediaAccess('microphone')
  })
  ipcMain.handle('sample:bytes', () => {
    const p = app.isPackaged ? join(process.resourcesPath, 'sample.mbtk') : join(__dirname, '../../resources/sample.mbtk')
    return readFileSync(p)
  })
  // desktop cursor relative to the main window, for "look at the mouse" without a camera (VTube Studio style)
  ipcMain.handle('cursor', () => {
    const p = screen.getCursorScreenPoint()
    const b = main?.getBounds()
    const d = screen.getDisplayNearestPoint(p).workArea
    if (!b) return null
    return { x: p.x - (b.x + b.width / 2), y: p.y - (b.y + b.height * 0.35), w: d.width, h: d.height }
  })
  ipcMain.handle('shell:open', (_e, url: string) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url)
  })
}

app.whenReady().then(async () => {
  if (shotDir && process.platform === 'darwin') app.dock?.hide()
  protocol.handle('mbfile', (req) => {
    const u = new URL(req.url)
    // mbfile://models/<id>/<path>
    if (u.host !== 'models') return new Response('bad', { status: 400 })
    const [, id, ...rest] = decodeURIComponent(u.pathname).split('/')
    const p = join(modelDir(id), ...rest.filter((s) => s !== '..'))
    return net.fetch(pathToFileURL(p).toString())
  })
  registerIpc()
  const s = loadSettings()
  try {
    await server.start(s.outputPort)
  } catch {
    try {
      await server.start(s.outputPort + 1)
    } catch {}
  }
  applyHotkeys(s)
  createMain()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMain()
  })
})

app.on('will-quit', () => globalShortcut.unregisterAll())
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
