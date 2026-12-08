// Landing page: the hero runs the real Mabataki engine on the bundled sample model.
import { Player } from '../src/renderer/src/engine/player'
import type { MotionName } from '../src/renderer/src/engine/animator'
import type { MbModel } from '../src/renderer/src/engine/types'
import { AutoActor } from '../src/renderer/src/engine/autoact'
import { svgIcon } from '../src/renderer/src/icons'
import { getLang, setLang, startI18n, type Lang } from '../src/renderer/src/i18n'
import EN from './en.json'

const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector(s) as T | null
const $$ = <T extends Element = HTMLElement>(s: string) => Array.from(document.querySelectorAll(s)) as T[]
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))

async function loadSample(): Promise<MbModel> {
  const model = (await (await fetch('/sample/model.json')).json()) as MbModel
  for (const k of Object.keys(model.images)) model.images[k] = '/sample/' + model.images[k]
  return model
}

// ---------- hero stage ----------
async function hero(model: MbModel) {
  const stage = $('#stage')!
  const canvas = $<HTMLCanvasElement>('#stage-canvas')!
  let player: Player
  try {
    player = new Player(canvas, { fit: 0.96, anchor: 'bottom' })
  } catch {
    stage.classList.add('nogl')
    return
  }
  player.renderer.background = [0, 0, 0, 0]
  await player.load(model)
  player.start()

  // look at the cursor, wherever it is on the page
  const target = { yaw: 0, pitch: 0, on: false, at: 0 }
  window.addEventListener('pointermove', (e) => {
    const r = stage.getBoundingClientRect()
    const cx = r.left + r.width / 2
    const cy = r.top + r.height * 0.3
    target.yaw = clamp((e.clientX - cx) / (window.innerWidth * 0.45), -1, 1)
    target.pitch = clamp((e.clientY - cy) / (window.innerHeight * 0.6), -1, 1)
    target.on = true
    target.at = performance.now()
  })
  document.addEventListener('pointerleave', () => {
    target.yaw = 0
    target.pitch = 0
    target.on = false
  })

  // the cursor: the eyes go first, the head follows (engine look-at); left alone for a while, she acts on her own
  const actor = new AutoActor(() => model.expressions.map((e) => e.name))
  let lastT = performance.now()
  let acting = false
  player.onFrame = () => {
    const now = performance.now()
    const dt = Math.min(0.1, (now - lastT) / 1000)
    lastT = now
    const idle = !target.on || now - target.at > 6000
    if (idle && !expr) {
      if (!acting) actor.reset()
      acting = true
      actor.step(dt, player.input, player.animator)
    } else {
      if (acting) player.animator?.setExpression(expr)
      acting = false
      player.input.lookX = target.yaw
      player.input.lookY = target.pitch * 0.8
      player.input.gazeTracked = true
      player.input.mouth = 0
      player.input.voice = 0
    }
  }

  const motion = (m: MotionName) => {
    player.trigger(m)
    if (m === 'hop') $('[data-m="hop"]')?.classList.toggle('on')
  }
  let expr: string | null = null
  const express = (name: string) => {
    expr = expr === name ? null : name
    player.animator?.setExpression(expr)
    $$('[data-x]').forEach((b) => b.classList.toggle('on', b.dataset.x === expr))
  }
  stage.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('button')) return
    motion('jump')
  })
  $$('[data-m]').forEach((b) => b.addEventListener('click', () => motion(b.dataset.m as MotionName)))
  $$('[data-x]').forEach((b) => b.addEventListener('click', () => express(b.dataset.x!)))
  window.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || (e.target as HTMLElement).closest('input, textarea')) return
    const map: Record<string, MotionName> = { ' ': 'jump', h: 'hop', n: 'nod', t: 'tilt', w: 'wiggle' }
    const m = map[e.key.toLowerCase()]
    if (m) {
      if (e.key === ' ' && window.scrollY > window.innerHeight * 0.6) return
      e.preventDefault()
      motion(m)
    } else if (e.key === '1') express('にっこり')
    else if (e.key === '2') express('びっくり')
    else if (e.key === '3') express('てれ')
    else if (e.key === '4') express('むっ')
  })

  // pause when the hero is off screen or the tab is hidden (no GPU work nobody sees)
  let visible = true
  new IntersectionObserver(([en]) => {
    visible = en.isIntersecting
    player.paused = !visible || document.hidden
  }).observe(stage)
  document.addEventListener('visibilitychange', () => (player.paused = !visible || document.hidden))
}

// ---------- exploded layers ----------
const ALT = new Set(['eyeClosed', 'mouthHalf', 'mouthOpen', 'expression'])

function explode(model: MbModel) {
  const host = $('[data-explode]')!
  const section = $('#how')!
  const list = $('[data-layer-list]')!
  const deck = document.createElement('div')
  deck.className = 'deck'
  host.appendChild(deck)
  const plates = model.layers.map((l, i) => {
    const p = document.createElement('div')
    p.className = 'plate'
    const img = document.createElement('img')
    img.src = model.images[l.image]
    img.alt = ''
    img.loading = 'lazy'
    const frame = document.createElement('div')
    frame.className = 'frame'
    const name = document.createElement('span')
    name.className = 'name'
    name.textContent = l.name
    p.append(frame, img, name)
    deck.appendChild(p)
    return { el: p, img, name, layer: l, i }
  })
  const n = plates.length
  const count = $('[data-layer-count]')
  if (count) count.textContent = String(n)
  // the list names kinds of parts (31 chips would be noise): in draw order, with how many of each
  const LABEL: Record<string, string> = {
    hairBack: '後ろ髪', legs: '下半身', body: model.layers.some((l) => l.role === 'legs') ? '上半身' : '体', arm: '腕', wing: '翼', tail: 'しっぽ', face: '顔', eyeClosed: '閉じた目', eye: '目', eyeMask: '白目', iris: '瞳',
    mouth: '口', mouthHalf: '口', mouthOpen: '口', expression: '表情', hairFront: '前髪・横髪', hairAcc: '頭の飾り'
  }
  const kinds: { label: string; first: number; n: number }[] = []
  plates.forEach((p) => {
    const label = LABEL[p.layer.role] ?? p.layer.name
    const k = kinds.find((x) => x.label === label)
    if (k) k.n++
    else kinds.push({ label, first: p.i, n: 1 })
  })
  const nExpr = new Set(model.layers.filter((l) => l.role === 'expression').map((l) => l.expression)).size
  const items = kinds.map((k) => {
    const li = document.createElement('li')
    li.textContent = k.label === '表情' ? `表情 ${nExpr}種` : k.n > 1 && k.label !== '口' ? `${k.label}（左右）` : k.label === '口' ? '口（閉じ・半開き・開き）' : k.label
    list.appendChild(li)
    return { li, first: k.first }
  })

  const layout = () => {
    const H = host.clientHeight
    const W = host.clientWidth
    const s = Math.min(H / model.height, W / model.width) * 0.92
    const ox = (W - model.width * s) / 2
    const oy = (H - model.height * s) / 2
    for (const p of plates) {
      const r = p.layer.rect
      Object.assign(p.el.style, { left: `${ox + r.x * s}px`, top: `${oy + r.y * s}px`, width: `${r.w * s}px`, height: `${r.h * s}px` })
      Object.assign(p.img.style, { left: '0', top: '0', width: `${r.w * s}px`, height: `${r.h * s}px` })
      Object.assign(p.name.style, { left: `${r.w * s + 8}px`, top: '0' })
    }
  }

  let raf = 0
  const update = () => {
    raf = 0
    const r = section.getBoundingClientRect()
    const total = section.offsetHeight - window.innerHeight
    const t = total > 0 ? clamp(-r.top / total, 0, 1) : 0.6
    const p = clamp((t - 0.08) / 0.7, 0, 1)
    const e = p * p * (3 - 2 * p)
    host.classList.toggle('open', e > 0.35)
    deck.style.transform = `rotateX(${e * 52}deg) rotateZ(${-e * 32}deg) scale(${1 - e * 0.18})`
    for (const pl of plates) {
      // the whole stack spans a fixed depth, however many parts the model has
      const z = (pl.i - (n - 1) / 2) * Math.min(46, 520 / Math.max(1, n - 1)) * e
      pl.el.style.transform = `translateZ(${z}px)`
      // alternates (closed eyes, open mouth, expressions) only appear once the stack is apart
      pl.el.style.opacity = ALT.has(pl.layer.role) ? String(clamp((e - 0.3) / 0.4, 0, 1)) : '1'
    }
    for (const it of items) it.li.classList.toggle('lit', e > 0.05 && it.first <= Math.round(e * (n - 1)))
  }
  const onScroll = () => {
    if (!raf) raf = requestAnimationFrame(update)
  }
  layout()
  update()
  window.addEventListener('scroll', onScroll, { passive: true })
  window.addEventListener('resize', () => {
    layout()
    onScroll()
  })
}

// ---------- before / after slider ----------
function compare() {
  const box = $('[data-compare]')
  const input = box?.querySelector('input')
  if (!box || !input) return
  const set = () => box.style.setProperty('--cut', `${input.value}%`)
  input.addEventListener('input', set)
  set()
}

// ---------- downloads ----------
async function downloads() {
  const ua = navigator.userAgent
  const isWin = /Windows/.test(ua)
  const isMac = /Macintosh|Mac OS X/.test(ua)
  let macArch = 'arm64'
  if (isMac) {
    try {
      const gl = document.createElement('canvas').getContext('webgl')
      const ext = gl?.getExtension('WEBGL_debug_renderer_info')
      const gpu = ext ? String(gl!.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : ''
      if (/Intel|AMD|Radeon/i.test(gpu)) macArch = 'x64'
    } catch {}
  }
  const mine = isWin ? 'win-x64-setup.exe' : isMac ? `mac-${macArch}.dmg` : null
  const note = $('[data-dl-note]')
  if (note)
    note.textContent = isWin ? 'Windows 用／無料' : isMac ? (macArch === 'arm64' ? 'Mac（Apple シリコン）用／無料' : 'Mac（Intel）用／無料') : 'Mac・Windows 用（スマホ非対応）／無料'
  $$<HTMLAnchorElement>('[data-asset]').forEach((a) => a.classList.toggle('me', a.dataset.asset === mine))

  try {
    const res = await fetch('https://api.github.com/repos/nakatsuka-k/mabataki/releases/latest', { headers: { Accept: 'application/vnd.github+json' } })
    if (!res.ok) return
    const rel = (await res.json()) as { tag_name: string; published_at: string; assets: { name: string; browser_download_url: string; size: number }[] }
    const find = (suffix: string) => rel.assets.find((x) => x.name.endsWith(suffix))
    $$<HTMLAnchorElement>('[data-asset]').forEach((a) => {
      const f = find(a.dataset.asset!)
      if (f) {
        a.href = f.browser_download_url
        a.querySelector('.sub')!.append(Object.assign(document.createElement('span'), { textContent: ` · ${Math.round(f.size / 1e6)}MB` }))
      }
    })
    const primary = $<HTMLAnchorElement>('[data-dl="primary"]')
    const f = mine ? find(mine) : null
    if (primary && f) primary.href = f.browser_download_url
    $$('[data-version]').forEach((el) => (el.textContent = rel.tag_name.replace(/^v/, '')))
    const meta = $('[data-release-meta]')
    if (meta) meta.textContent = `最新は ${rel.tag_name}（${new Date(rel.published_at).toLocaleDateString('ja-JP')} 公開）です。`
  } catch {}
}

// ---------- copy the OBS URL ----------
function copyButtons() {
  $$<HTMLButtonElement>('[data-copy]').forEach((b) =>
    b.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(b.dataset.copy!)
        b.lastChild!.textContent = 'コピーしました'
        setTimeout(() => (b.lastChild!.textContent = 'コピー'), 1600)
      } catch {}
    })
  )
}

// ---------- icons and language ----------
function chrome() {
  $$('[data-icon]').forEach((el) => el.insertAdjacentHTML('afterbegin', svgIcon(el.dataset.icon!, el.classList.contains('dl') ? 20 : 16)))
  const saved = localStorage.getItem('lang') as Lang | null
  startI18n(EN as Record<string, string>, saved ?? (navigator.language.toLowerCase().startsWith('ja') ? 'ja' : 'en'))
  const btn = $('[data-lang-toggle]')
  const label = () => btn && (btn.lastChild!.textContent = getLang() === 'ja' ? 'EN' : 'JA')
  label()
  btn?.addEventListener('click', () => {
    const next: Lang = getLang() === 'ja' ? 'en' : 'ja'
    setLang(next)
    localStorage.setItem('lang', next)
    label()
  })
}

chrome()
compare()
downloads()
copyButtons()
loadSample().then((m) => {
  hero(m)
  explode(m)
})
