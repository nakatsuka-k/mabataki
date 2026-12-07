// Stage page: used as the OBS Browser Source (served by the app at http://127.0.0.1:<port>/)
// and as the transparent desktop overlay window. Renders poses streamed from the studio;
// falls back to its own idle animation when no studio frames arrive.
import { Player } from '../engine/player'
import type { MbModel } from '../engine/types'
import { decodePose } from '../engine/posecodec'

const q = new URLSearchParams(location.search)
const overlay = q.get('overlay') === '1'
const port = q.get('port') ?? location.port
const base = location.protocol.startsWith('http') && !overlay ? '' : `http://127.0.0.1:${port}`
const canvas = document.getElementById('c') as HTMLCanvasElement
const msg = document.getElementById('msg') as HTMLDivElement
const fit = parseFloat(q.get('fit') ?? (overlay ? '0.96' : '0.92'))
const player = new Player(canvas, { fit, anchor: (q.get('anchor') as 'bottom' | 'center') ?? 'bottom' })
const qf = q.get('frame')
if (qf === 'bust' || qf === 'face') player.framing = qf
const bg = q.get('bg')
if (bg) document.body.style.background = bg.startsWith('#') || /^[a-z]+$/.test(bg) ? bg : `#${bg}`
let lastPose = 0
let currentId: string | null = null

if (overlay) {
  document.body.classList.add('overlay')
  document.getElementById('close')!.onclick = () => window.close()
}

function show(text: string) {
  msg.textContent = text
  msg.style.display = text ? 'block' : 'none'
}

async function loadModel(id: string | null) {
  if (!id) {
    show('Mabataki のスタジオで「配信」タブを開くと、ここにモデルが出ます')
    return
  }
  if (id === currentId) {
    // same model: reload for edits
  }
  currentId = id
  try {
    const m = (await (await fetch(`${base}/models/${id}/model.json?t=${Date.now()}`)).json()) as MbModel
    const images: Record<string, string> = {}
    for (const [k, rel] of Object.entries(m.images)) images[k] = `${base}/models/${id}/${rel}?t=${m.updatedAt}`
    await player.load({ ...m, images })
    show('')
  } catch {
    show('モデルを読み込めませんでした')
  }
}

function onMessage(raw: string) {
  const m = JSON.parse(raw)
  if (m.type === 'pose') {
    player.externalPose = decodePose(m)
    // the studio's choice wins over the URL while it streams
    if (!qf && (m.f === 'full' || m.f === 'bust' || m.f === 'face')) player.framing = m.f
    lastPose = performance.now()
  } else if (m.type === 'model') loadModel(m.id)
}

// fall back to local animation if the studio stops streaming
setInterval(() => {
  if (performance.now() - lastPose > 600) player.externalPose = null
}, 300)

if (overlay && window.mb) {
  window.mb.on('pose', (raw) => onMessage(raw as string))
  loadModel(q.get('model'))
}

function connect() {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data)
    if (m.type === 'model') loadModel(m.id)
    else if (!overlay) onMessage(e.data)
  }
  ws.onclose = () => setTimeout(connect, 1500)
  ws.onerror = () => ws.close()
}
connect()
player.start()
if (!overlay) show('接続中…')
