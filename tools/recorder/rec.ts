// ?m=g1_pre,g1_new&t=前,後&zoom=1&bg=checker  — window.step() advances one 1/30 s frame of a fixed, slow script
import { Player } from '../../src/renderer/src/engine/player'
import type { MbModel } from '../../src/renderer/src/engine/types'

const q = new URLSearchParams(location.search)
const names = (q.get('m') ?? '').split(',').filter(Boolean)
const tags = (q.get('t') ?? '').split(',')
const zoom = Number(q.get('zoom') ?? 1)
const focusY = Number(q.get('fy') ?? 0.25)
const bg = (q.get('bg') ?? '244,241,236').split(',').map((v) => Number(v) / 255)

// calm motion: turn, hold, turn back; slow eases (no constant swaying)
type Key = [t: number, yaw: number, pitch: number]
const KEYS: Key[] = [
  [0, 0, 0], [1.2, 0, 0], [2.6, 0.85, 0], [4.2, 0.85, 0], [5.8, -0.85, 0], [7.4, -0.85, 0],
  [8.8, -0.5, -0.6], [10.0, -0.5, -0.6], [11.4, 0.5, 0.5], [12.6, 0.5, 0.5], [14.0, 0, 0], [15.0, 0, 0]
]
export const DURATION = 15
const ease = (x: number) => x * x * (3 - 2 * x)
function at(t: number) {
  for (let i = 0; i < KEYS.length - 1; i++) {
    const [t0, y0, p0] = KEYS[i]
    const [t1, y1, p1] = KEYS[i + 1]
    if (t <= t1) {
      const k = ease(Math.min(1, Math.max(0, (t - t0) / (t1 - t0))))
      return { yaw: y0 + (y1 - y0) * k, pitch: p0 + (p1 - p0) * k }
    }
  }
  return { yaw: 0, pitch: 0 }
}

async function load(name: string): Promise<MbModel> {
  const model = (await (await fetch(`/m/${name}/model.json`)).json()) as MbModel
  for (const k of Object.keys(model.images)) model.images[k] = `/m/${name}/` + model.images[k]
  return model
}

const players: Player[] = []
const row = document.getElementById('row')!
for (const [i, n] of names.entries()) {
  const cell = document.createElement('div')
  cell.className = 'cell'
  const c = document.createElement('canvas')
  cell.appendChild(c)
  if (tags[i]) {
    const t = document.createElement('div')
    t.className = 'tag'
    t.textContent = tags[i]
    cell.appendChild(t)
  }
  row.appendChild(cell)
  const p = new Player(c, { fit: 0.96, anchor: 'center' })
  p.renderer.background = [bg[0], bg[1], bg[2], 1]
  await p.load(await load(n))
  p.userZoom = zoom
  players.push(p)
}
let t = 0
;(window as any).duration = DURATION
;(window as any).caption = (s: string) => (document.getElementById('cap')!.textContent = s)
;(window as any).step = () => {
  const { yaw, pitch } = at(t)
  for (const p of players) {
    p.input.yaw = yaw
    p.input.pitch = pitch
    if (zoom !== 1 && p.model) p.userPan = { x: 0, y: (p.model.height * (0.5 - focusY)) * p.view.zoom }
    p.frame(1 / 30)
  }
  t += 1 / 30
  return t
}
;(window as any).ready = true
