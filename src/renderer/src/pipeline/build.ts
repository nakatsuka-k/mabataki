// Turns one illustration (+ optional AI-generated variants) into a layered, rigged Mabataki model.
import type { LayerRole, MbLayer, Rect, RigConfig } from '../engine/types'
import { defaultRig } from '../engine/types'
import {
  and,
  bbox,
  blurField,
  close,
  components,
  count,
  cutout,
  diffField,
  dilate,
  distanceFrom,
  ellipseMask,
  erode,
  feather,
  fillHoles,
  findShift,
  makeImg,
  open,
  or,
  pushPull,
  rectMask,
  resizeImg,
  shiftImg,
  sub,
  cloneImg,
  type Img,
  type Mask
} from './imageops'

export const L = { none: 0, hair: 1, face: 2, neck: 3, eye: 4, brow: 5, mouth: 6, headAcc: 7, body: 8, skin: 9, unknown: 255 } as const

/** Colours requested from the image model for the part map. Keep in sync with PARTMAP_PROMPT. */
const PALETTE: [number, [number, number, number]][] = [
  [L.none, [128, 128, 128]],
  [L.hair, [255, 0, 255]],
  [L.face, [0, 255, 0]],
  [L.neck, [0, 0, 255]],
  [L.eye, [0, 255, 255]],
  [L.brow, [255, 0, 0]],
  [L.mouth, [255, 128, 0]],
  [L.headAcc, [128, 0, 255]],
  [L.body, [255, 255, 0]],
  [L.skin, [255, 255, 255]],
  [L.unknown, [0, 0, 0]]
]

export interface Analysis {
  name?: string
  hairColor?: string
  skinColor?: string
  hairLength?: 'short' | 'medium' | 'long'
  /** Boxes normalised 0..1000 as [ymin, xmin, ymax, xmax]. */
  face?: number[]
  eyeLeft?: number[]
  eyeRight?: number[]
  mouth?: number[]
  energy?: number
}

export interface BuildInput {
  original: Img
  partmap?: Img
  eyesClosed?: Img
  mouthOpen?: Img
  mouthHalf?: Img
  expressions?: { name: string; img: Img }[]
  analysis?: Analysis
}

export interface BuiltLayer {
  meta: Omit<MbLayer, 'image'>
  img: Img
}

export interface BuildResult {
  width: number
  height: number
  layers: BuiltLayer[]
  rig: RigConfig
  labels: Uint8Array
  character: Img
  notes: string[]
}

type Progress = (stage: string, p: number) => void

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

function classify(pm: Img): Uint8Array {
  const n = pm.w * pm.h
  const out = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    const r = pm.data[i * 4]
    const g = pm.data[i * 4 + 1]
    const b = pm.data[i * 4 + 2]
    let best = 255
    let bd = Infinity
    for (const [lab, [pr, pg, pb]] of PALETTE) {
      const d = (r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2
      if (d < bd) {
        bd = d
        best = lab
      }
    }
    out[i] = bd > 105 * 105 ? L.unknown : best
  }
  return out
}

/** 3x3 majority filter to clean JPEG fringes between flat regions. */
function majority(lab: Uint8Array, w: number, h: number) {
  const out = lab.slice()
  const cnt = new Uint16Array(256)
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      let best = lab[y * w + x]
      let bc = 0
      const seen: number[] = []
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const v = lab[(y + dy) * w + x + dx]
          if (cnt[v] === 0) seen.push(v)
          cnt[v]++
        }
      for (const v of seen) {
        if (cnt[v] > bc) {
          bc = cnt[v]
          best = v
        }
        cnt[v] = 0
      }
      if (bc >= 5) out[y * w + x] = best
    }
  }
  return out
}

function maskOf(lab: Uint8Array, ...ids: number[]): Mask {
  const m = new Uint8Array(lab.length)
  for (let i = 0; i < lab.length; i++) if (ids.includes(lab[i])) m[i] = 1
  return m
}

/** Spreads labels into unknown pixels (lineart etc.) from the nearest labelled neighbour. */
function propagate(lab: Uint8Array, w: number, h: number) {
  let frontier: number[] = []
  for (let i = 0; i < lab.length; i++) if (lab[i] === L.unknown) frontier.push(i)
  for (let pass = 0; pass < 64 && frontier.length; pass++) {
    const next: number[] = []
    const updates: [number, number][] = []
    for (const i of frontier) {
      const x = i % w
      const y = (i / w) | 0
      const cand = [x > 0 ? lab[i - 1] : 255, x < w - 1 ? lab[i + 1] : 255, y > 0 ? lab[i - w] : 255, y < h - 1 ? lab[i + w] : 255]
      let pick = 255
      for (const c of cand) if (c !== L.unknown && c !== L.none) pick = pick === 255 || c === L.hair ? c : pick
      if (pick !== 255) updates.push([i, pick])
      else next.push(i)
    }
    for (const [i, v] of updates) lab[i] = v
    frontier = next
  }
  for (const i of frontier) lab[i] = L.none
}

function boxToRect(b: number[] | undefined, w: number, h: number) {
  if (!b || b.length !== 4) return null
  const [y0, x0, y1, x1] = b
  return { x0: (x0 / 1000) * w, y0: (y0 / 1000) * h, x1: (x1 / 1000) * w, y1: (y1 / 1000) * h }
}

function hexToRgb(hex?: string): [number, number, number] | null {
  if (!hex) return null
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) return null
  const v = parseInt(m[1], 16)
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255]
}

/** Fallback labels when no part map is available: background flood fill + analysis boxes + colour keys. */
function labelsFromAnalysis(img: Img, a: Analysis | undefined, alphaKnown: boolean): Uint8Array {
  const { w, h } = img
  const n = w * h
  const lab = new Uint8Array(n).fill(L.body)
  // background: flood fill from the border by colour similarity
  if (!alphaKnown) {
    const ref = [0, 0, 0]
    let k = 0
    for (let x = 0; x < w; x += 4) {
      for (const y of [0, h - 1]) {
        const j = (y * w + x) * 4
        ref[0] += img.data[j]
        ref[1] += img.data[j + 1]
        ref[2] += img.data[j + 2]
        k++
      }
    }
    ref[0] /= k
    ref[1] /= k
    ref[2] /= k
    const bgLike = new Uint8Array(n)
    for (let i = 0; i < n; i++) {
      const j = i * 4
      const d = Math.abs(img.data[j] - ref[0]) + Math.abs(img.data[j + 1] - ref[1]) + Math.abs(img.data[j + 2] - ref[2])
      bgLike[i] = d < 36 ? 1 : 0
    }
    const { labels, comps } = components(bgLike, w, h)
    const border = new Set<number>()
    for (const c of comps) if (c.x0 === 0 || c.y0 === 0 || c.x1 === w - 1 || c.y1 === h - 1) border.add(c.label)
    for (let i = 0; i < n; i++) if (border.has(labels[i])) lab[i] = L.none
  } else {
    for (let i = 0; i < n; i++) if (img.data[i * 4 + 3] < 20) lab[i] = L.none
  }
  const face = boxToRect(a?.face, w, h)
  const hair = hexToRgb(a?.hairColor)
  if (hair) {
    for (let i = 0; i < n; i++) {
      if (lab[i] === L.none) continue
      const j = i * 4
      const d = Math.abs(img.data[j] - hair[0]) + Math.abs(img.data[j + 1] - hair[1]) + Math.abs(img.data[j + 2] - hair[2])
      if (d < 70) lab[i] = L.hair
    }
  }
  if (face) {
    const cx = (face.x0 + face.x1) / 2
    const cy = (face.y0 + face.y1) / 2
    const em = ellipseMask(w, h, cx, cy, (face.x1 - face.x0) / 2, (face.y1 - face.y0) / 2)
    for (let i = 0; i < n; i++) if (em[i] && lab[i] !== L.none && lab[i] !== L.hair) lab[i] = L.face
  }
  for (const b of [a?.eyeLeft, a?.eyeRight]) {
    const r = boxToRect(b, w, h)
    if (!r) continue
    const em = ellipseMask(w, h, (r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2, (r.x1 - r.x0) / 2, (r.y1 - r.y0) / 2)
    for (let i = 0; i < n; i++) if (em[i] && lab[i] !== L.none) lab[i] = L.eye
  }
  const m = boxToRect(a?.mouth, w, h)
  if (m) {
    const em = ellipseMask(w, h, (m.x0 + m.x1) / 2, (m.y0 + m.y1) / 2, (m.x1 - m.x0) / 2 + 1, (m.y1 - m.y0) / 2 + 1)
    for (let i = 0; i < n; i++) if (em[i] && lab[i] !== L.none) lab[i] = L.mouth
  }
  return lab
}

function diffMask(a: Img, b: Img, thr: number): Mask {
  const d = blurField(diffField(a, b), a.w, a.h, 1)
  const m = new Uint8Array(a.w * a.h)
  for (let i = 0; i < m.length; i++) m[i] = d[i] > thr ? 1 : 0
  return open(m, a.w, a.h, 1)
}

function alignVariant(orig: Img, v: Img): Img {
  const r = resizeImg(v, orig.w, orig.h)
  const { dx, dy } = findShift(orig, r, 12)
  return shiftImg(r, dx, dy)
}

export async function buildModel(input: BuildInput, progress: Progress = () => {}): Promise<BuildResult> {
  const notes: string[] = []
  const O = input.original
  const { w, h } = O
  const n = w * h

  // ---------- 1. labels ----------
  progress('labels', 0.05)
  let alphaKnown = false
  {
    let transparent = 0
    for (let i = 0; i < n; i += 7) if (O.data[i * 4 + 3] < 250) transparent++
    alphaKnown = transparent > n / 7 / 50
  }
  let lab: Uint8Array
  if (input.partmap) {
    const pm = alignVariant(O, input.partmap)
    lab = majority(classify(pm), w, h)
    // background = gray connected to the border
    const grey = maskOf(lab, L.none)
    const { labels, comps } = components(grey, w, h)
    const border = new Set<number>()
    for (const c of comps) if (c.x0 === 0 || c.y0 === 0 || c.x1 === w - 1 || c.y1 === h - 1) border.add(c.label)
    for (let i = 0; i < n; i++) if (lab[i] === L.none && !border.has(labels[i])) lab[i] = L.unknown
    // tiny islands -> unknown
    for (const id of [L.hair, L.face, L.neck, L.eye, L.brow, L.mouth, L.headAcc, L.body, L.skin]) {
      const m = maskOf(lab, id)
      const cc = components(m, w, h)
      const small = new Set(cc.comps.filter((c) => c.area < Math.max(12, n * 0.00002)).map((c) => c.label))
      if (small.size) for (let i = 0; i < n; i++) if (cc.labels[i] && small.has(cc.labels[i])) lab[i] = L.unknown
    }
    propagate(lab, w, h)
    if (alphaKnown) for (let i = 0; i < n; i++) if (O.data[i * 4 + 3] < 16) lab[i] = L.none
  } else {
    notes.push('partmap-missing')
    lab = labelsFromAnalysis(O, input.analysis, alphaKnown)
  }
  progress('labels', 0.2)

  // ---------- 2. alpha matte ----------
  const fg = new Uint8Array(n)
  for (let i = 0; i < n; i++) fg[i] = lab[i] !== L.none ? 1 : 0
  const C = cloneImg(O)
  if (!alphaKnown) {
    const distFg = distanceFrom(fg, w, h)
    const bgKnown = new Uint8Array(n)
    for (let i = 0; i < n; i++) bgKnown[i] = !fg[i] && distFg[i] > 5 ? 1 : 0
    const B = cloneImg(O)
    const all = new Uint8Array(n).fill(1)
    pushPull(B, bgKnown, all)
    for (let i = 0; i < n; i++) {
      const j = i * 4
      if (fg[i]) {
        C.data[j + 3] = 255
        continue
      }
      if (distFg[i] > 5) {
        C.data[j + 3] = 0
        continue
      }
      const d = Math.max(Math.abs(O.data[j] - B.data[j]), Math.abs(O.data[j + 1] - B.data[j + 1]), Math.abs(O.data[j + 2] - B.data[j + 2]))
      const a = smoothstep(10, 70, d)
      C.data[j + 3] = Math.round(a * 255)
      if (a > 0.02) {
        for (let k = 0; k < 3; k++) C.data[j + k] = Math.min(255, Math.max(0, (O.data[j + k] - (1 - a) * B.data[j + k]) / a))
        // give soft edge pixels a label so they travel with a layer
        lab[i] = L.unknown
      }
    }
    // assign soft-edge pixels to the nearest part
    propagate(lab, w, h)
  }
  progress('matte', 0.3)

  // ---------- 3. geometry ----------
  const hair = maskOf(lab, L.hair)
  const faceSkin = maskOf(lab, L.face)
  const faceAll = maskOf(lab, L.face, L.eye, L.mouth, L.brow)
  const neck = maskOf(lab, L.neck)
  const bodySet = maskOf(lab, L.body, L.skin, L.neck)

  const faceCC = components(faceAll, w, h)
  const mainFace = faceCC.comps.sort((a, b) => b.area - a.area)[0]
  let faceBB: Rect
  if (mainFace) faceBB = { x: mainFace.x0, y: mainFace.y0, w: mainFace.x1 - mainFace.x0 + 1, h: mainFace.y1 - mainFace.y0 + 1 }
  else {
    const r = boxToRect(input.analysis?.face, w, h)
    faceBB = r ? { x: r.x0, y: r.y0, w: r.x1 - r.x0, h: r.y1 - r.y0 } : { x: w * 0.38, y: h * 0.12, w: w * 0.24, h: h * 0.2 }
    notes.push('face-guessed')
  }

  const eyeCC = components(maskOf(lab, L.eye), w, h)
  let eyes = eyeCC.comps
    .filter((c) => c.cy > faceBB.y - faceBB.h * 0.2 && c.cy < faceBB.y + faceBB.h * 1.1 && c.area > n * 0.00004)
    .sort((a, b) => b.area - a.area)
    .slice(0, 2)
    .sort((a, b) => a.cx - b.cx)
  const chinY = faceBB.y + faceBB.h
  const eyeLine = eyes.length ? eyes.reduce((s, e) => s + e.cy, 0) / eyes.length : faceBB.y + faceBB.h * 0.55
  // width of the face at eye level
  let fx0 = w
  let fx1 = 0
  for (let y = Math.round(eyeLine - 3); y <= Math.round(eyeLine + 3); y++) {
    if (y < 0 || y >= h) continue
    for (let x = 0; x < w; x++) {
      if (faceAll[y * w + x] && faceCC.labels[y * w + x] === mainFace?.label) {
        if (x < fx0) fx0 = x
        if (x > fx1) fx1 = x
      }
    }
  }
  if (fx1 <= fx0) {
    fx0 = faceBB.x
    fx1 = faceBB.x + faceBB.w
  }
  const faceCx = eyes.length === 2 ? (eyes[0].cx + eyes[1].cx) / 2 : (fx0 + fx1) / 2
  const faceW = Math.max(fx1 - fx0, faceBB.w * 0.8)
  const lowerH = Math.max(8, chinY - eyeLine)
  const rig = defaultRig(w, h)
  rig.faceCenter = { x: faceCx, y: eyeLine + lowerH * 0.35 }
  rig.faceRadius = { x: faceW / 2, y: lowerH * 1.1 }
  rig.eyeLine = eyeLine
  const neckBB = bbox(neck, w, h)
  rig.neck = { x: neckBB ? neckBB.x + neckBB.w / 2 : faceCx, y: chinY + lowerH * 0.12 }
  const bodyBB = bbox(bodySet, w, h)
  rig.hip = { x: bodyBB ? bodyBB.x + bodyBB.w / 2 : faceCx, y: bodyBB ? bodyBB.y + bodyBB.h : h }

  // head ellipse (forehead included), used to split bangs and to bound face fills
  const ery = lowerH * 1.25
  const headE = ellipseMask(w, h, faceCx, chinY - ery, (faceW / 2) * 1.06, ery)
  const bangsCut = eyeLine + lowerH * 0.4
  // face-ish labels far from the head (e.g. orange drawstrings read as "mouth") belong to the body
  {
    const headZone = or(dilate(headE, w, h, Math.round(lowerH * 0.35)), rectMask(w, h, faceBB.x - 4, faceBB.y - 4, faceBB.x + faceBB.w + 4, chinY + 4))
    for (let i = 0; i < n; i++) {
      const v = lab[i]
      if ((v === L.face || v === L.eye || v === L.mouth || v === L.brow || v === L.headAcc) && !headZone[i] && (v !== L.headAcc || i / w > chinY + lowerH * 0.3)) {
        lab[i] = L.body
        bodySet[i] = 1
      }
    }
  }
  let hairFront = and(hair, and(headE, rectMask(w, h, 0, 0, w - 1, bangsCut)))
  {
    const cc = components(hairFront, w, h)
    const keep = new Set(cc.comps.filter((c) => c.area > n * 0.0003).map((c) => c.label))
    hairFront = new Uint8Array(n)
    for (let i = 0; i < n; i++) if (keep.has(cc.labels[i])) hairFront[i] = 1
  }
  progress('geometry', 0.4)

  // ---------- 4. eyes / mouth / expressions ----------
  const closedV = input.eyesClosed ? alignVariant(O, input.eyesClosed) : null
  const openV = input.mouthOpen ? alignVariant(O, input.mouthOpen) : null
  const halfV = input.mouthHalf ? alignVariant(O, input.mouthHalf) : null
  const dClosed = closedV ? diffMask(O, closedV, 26) : null
  const hairD = dilate(hair, w, h, 1)

  if (eyes.length < 2 && dClosed) {
    // no eye labels: derive from the blink diff inside the upper face
    const roi = rectMask(w, h, fx0, faceBB.y, fx1, eyeLine + lowerH * 0.5)
    const cc = components(close(and(dClosed, roi), w, h, 3), w, h)
    eyes = cc.comps
      .sort((a, b) => b.area - a.area)
      .slice(0, 2)
      .sort((a, b) => a.cx - b.cx)
    notes.push('eyes-from-diff')
  }

  const eyeRegions: Mask[] = []
  eyes.forEach((e) => {
    const cw = e.x1 - e.x0 + 1
    const chh = e.y1 - e.y0 + 1
    const roi = rectMask(w, h, e.x0 - cw * 0.4, e.y0 - chh * 0.9, e.x1 + cw * 0.4, e.y1 + chh * 0.6)
    const comp = new Uint8Array(n)
    for (let i = 0; i < n; i++) if (eyeCC.labels[i] === e.label) comp[i] = 1
    let reg = dilate(comp, w, h, Math.max(3, Math.round(chh * 0.22)))
    if (dClosed) {
      const dd = and(dClosed, roi)
      // keep only diff blobs touching the eye
      const cc = components(dd, w, h)
      const near = dilate(comp, w, h, Math.max(6, chh * 0.5))
      const keep = new Set<number>()
      for (let i = 0; i < n; i++) if (cc.labels[i] && near[i]) keep.add(cc.labels[i])
      for (let i = 0; i < n; i++) if (keep.has(cc.labels[i])) reg[i] = 1
    }
    reg = and(fillHoles(close(reg, w, h, 2), w, h), roi)
    reg = sub(dilate(reg, w, h, 1), hairD)
    eyeRegions.push(and(reg, fg))
  })

  let mouthRegion: Mask | null = null
  {
    const mcc = components(maskOf(lab, L.mouth), w, h)
    const mc = mcc.comps
      .filter((c) => c.cy > eyeLine && c.cy < chinY + lowerH * 0.2)
      .sort((a, b) => b.area - a.area)[0]
    const mw = mc ? mc.x1 - mc.x0 + 1 : faceW * 0.15
    const mcx = mc ? mc.cx : faceCx
    const mcy = mc ? mc.cy : eyeLine + lowerH * 0.62
    const roi = rectMask(w, h, mcx - Math.max(mw, faceW * 0.16), mcy - lowerH * 0.18, mcx + Math.max(mw, faceW * 0.16), chinY - lowerH * 0.02)
    let reg: Mask = new Uint8Array(n)
    if (mc) for (let i = 0; i < n; i++) if (mcc.labels[i] === mc.label) reg[i] = 1
    reg = dilate(reg, w, h, 2)
    for (const V of [openV, halfV]) {
      if (!V) continue
      const dd = and(diffMask(O, V, 24), roi)
      const cc = components(close(dd, w, h, 2), w, h)
      const big = cc.comps.sort((a, b) => b.area - a.area)[0]
      if (big) for (let i = 0; i < n; i++) if (cc.labels[i] === big.label) reg[i] = 1
    }
    if (count(reg) > 0) {
      reg = fillHoles(close(reg, w, h, 2), w, h)
      mouthRegion = and(sub(dilate(reg, w, h, 2), hairD), fg)
    }
  }

  const exprRegions: { name: string; region: Mask; img: Img }[] = []
  for (const ex of input.expressions ?? []) {
    const V = alignVariant(O, ex.img)
    const roi = and(dilate(headE, w, h, Math.round(lowerH * 0.15)), rectMask(w, h, 0, 0, w - 1, chinY + lowerH * 0.05))
    let reg = and(diffMask(O, V, 22), roi)
    reg = close(reg, w, h, 3)
    const cc = components(reg, w, h)
    const keep = new Set(cc.comps.filter((c) => c.area > n * 0.00005).map((c) => c.label))
    reg = new Uint8Array(n)
    for (let i = 0; i < n; i++) if (keep.has(cc.labels[i])) reg[i] = 1
    if (count(reg) < 30) {
      notes.push('expression-empty:' + ex.name)
      continue
    }
    reg = and(sub(dilate(fillHoles(reg, w, h), w, h, 2), hairD), fg)
    exprRegions.push({ name: ex.name, region: reg, img: V })
  }
  progress('features', 0.6)

  // ---------- 5. face layer with inpainting ----------
  const featureMask = eyeRegions.reduce((acc, m) => or(acc, m), mouthRegion ?? new Uint8Array(n))
  const underBangs = and(hairFront, headE)
  const faceSet = maskOf(lab, L.face, L.brow, L.headAcc, L.eye, L.mouth)
  const faceFill = or(featureMask, underBangs)
  const faceImg = cloneImg(C)
  {
    const known = new Uint8Array(n)
    const er = erode(faceSkin, w, h, 2)
    const featD = dilate(featureMask, w, h, 3)
    for (let i = 0; i < n; i++) {
      const j = i * 4
      const lum = O.data[j] * 0.3 + O.data[j + 1] * 0.59 + O.data[j + 2] * 0.11
      known[i] = er[i] && !featD[i] && lum > 95 ? 1 : 0
    }
    if (count(known) > 50) pushPull(faceImg, known, faceFill)
    for (let i = 0; i < n; i++) if (faceFill[i]) faceImg.data[i * 4 + 3] = 255
  }
  const faceLayerMask = sub(or(faceSet, faceFill), sub(hair, faceFill))
  progress('inpaint', 0.72)

  // ---------- 6. body layer with fills under hair and under the chin ----------
  const bodyImg = cloneImg(C)
  const bodyFill = new Uint8Array(n)
  if (bodyBB) {
    for (let y = bodyBB.y; y < bodyBB.y + bodyBB.h; y++) {
      let a = -1
      let b = -1
      for (let x = 0; x < w; x++) {
        if (bodySet[y * w + x]) {
          if (a < 0) a = x
          b = x
        }
      }
      if (a < 0) continue
      for (let x = a; x <= b; x++) {
        const i = y * w + x
        if (hair[i]) bodyFill[i] = 1
      }
    }
  }
  if (neckBB) {
    // neck continues upward under the chin so head tilts never open a gap
    let a = w
    let b = -1
    for (let y = neckBB.y; y < Math.min(h, neckBB.y + 6); y++)
      for (let x = neckBB.x; x < neckBB.x + neckBB.w; x++)
        if (neck[y * w + x]) {
          a = Math.min(a, x)
          b = Math.max(b, x)
        }
    if (b > a) {
      const top = Math.max(0, Math.round(chinY - lowerH * 0.45))
      for (let y = top; y < neckBB.y + 2; y++) for (let x = a + 1; x < b; x++) if (lab[y * w + x] !== L.none) bodyFill[y * w + x] = 1
    }
  }
  {
    const known = and(erode(bodySet, w, h, 1), sub(new Uint8Array(n).fill(1), bodyFill))
    if (count(known) > 50) pushPull(bodyImg, known, bodyFill)
    for (let i = 0; i < n; i++) if (bodyFill[i]) bodyImg.data[i * 4 + 3] = 255
  }
  const bodyMask = or(bodySet, bodyFill)
  progress('inpaint', 0.82)

  // ---------- 7. cut layers ----------
  const layers: BuiltLayer[] = []
  let seq = 0
  const add = (name: string, role: LayerRole, group: MbLayer['group'], src: Img, mask: Mask, depth: number, extra: Partial<MbLayer> = {}, soft = 1) => {
    const a = feather(mask, w, h, soft)
    const cut = cutout(src, a)
    if (!cut) return null
    const meta: Omit<MbLayer, 'image'> = {
      id: `${role}-${seq++}`,
      name,
      role,
      group,
      rect: cut.rect,
      depth,
      visible: true,
      opacity: 1,
      ...extra
    }
    layers.push({ meta, img: cut.img })
    return meta
  }

  add('体', 'body', 'body', bodyImg, bodyMask, 0, {}, 0)

  const hairBB = bbox(hair, w, h)
  const below = and(hair, rectMask(w, h, 0, chinY, w - 1, h - 1))
  let lx = 0
  let ln = 0
  let rx = 0
  let rn = 0
  for (let i = 0; i < n; i++)
    if (below[i]) {
      const x = i % w
      if (x < faceCx) (lx += x), ln++
      else (rx += x), rn++
    }
  const hairBottom = hairBB ? hairBB.y + hairBB.h : chinY
  const hairLen = Math.max(lowerH, hairBottom - eyeLine)
  add('後ろ髪', 'hairBack', 'head', C, hair, -0.3, {
    physics: {
      chains: [
        { root: { x: faceCx - faceW * 0.4, y: eyeLine }, length: hairLen, anchorX: ln ? lx / ln : faceCx - faceW * 0.6 },
        { root: { x: faceCx + faceW * 0.4, y: eyeLine }, length: hairLen, anchorX: rn ? rx / rn : faceCx + faceW * 0.6 }
      ],
      stiffness: 0.5,
      damping: 0.5,
      amount: 1
    }
  }, 0)

  add('顔', 'face', 'head', faceImg, faceLayerMask, 0, {}, 0)

  eyeRegions.forEach((reg, i) => {
    const side = i === 0 ? 'L' : 'R'
    if (closedV) add(side === 'L' ? '目閉じ（左）' : '目閉じ（右）', 'eyeClosed', 'head', closedV, reg, 0.28, { side }, 1)
  })
  eyeRegions.forEach((reg, i) => {
    const side = i === 0 ? 'L' : 'R'
    add(side === 'L' ? '目（左）' : '目（右）', 'eye', 'head', C, reg, 0.28, { side }, 1)
  })
  if (mouthRegion) {
    add('口', 'mouth', 'head', C, mouthRegion, 0.26, {}, 1)
    if (halfV) add('口（半開き）', 'mouthHalf', 'head', halfV, mouthRegion, 0.26, {}, 1)
    if (openV) add('口（開き）', 'mouthOpen', 'head', openV, mouthRegion, 0.26, {}, 1)
  }
  for (const ex of exprRegions) add(`表情：${ex.name}`, 'expression', 'head', ex.img, ex.region, 0.27, { expression: ex.name }, 2)

  const hfBB = bbox(hairFront, w, h)
  if (hfBB && count(hairFront) > n * 0.001) {
    add('前髪', 'hairFront', 'head', C, hairFront, 0.5, {
      physics: {
        chains: [{ root: { x: faceCx, y: hfBB.y }, length: Math.max(20, hfBB.y + hfBB.h - hfBB.y), anchorX: faceCx }],
        stiffness: 0.75,
        damping: 0.6,
        amount: 0.45
      }
    }, 0)
  } else notes.push('no-bangs')

  // hair-length driven defaults
  const lenRatio = hairLen / h
  rig.hair.amount = lenRatio > 0.5 ? 1 : lenRatio > 0.25 ? 0.8 : 0.55
  if (input.analysis?.energy != null) rig.idle.motion = 0.6 + Math.min(1, Math.max(0, input.analysis.energy)) * 0.8
  progress('done', 1)

  return { width: w, height: h, layers, rig, labels: lab, character: C, notes }
}

/** Debug visual of the label map (for the build screen). */
export function labelPreview(lab: Uint8Array, w: number, h: number): Img {
  const img = makeImg(w, h)
  const colors: Record<number, [number, number, number, number]> = {
    [L.hair]: [255, 92, 40, 255],
    [L.face]: [255, 214, 180, 255],
    [L.neck]: [240, 190, 160, 255],
    [L.eye]: [40, 40, 40, 255],
    [L.brow]: [90, 60, 50, 255],
    [L.mouth]: [200, 60, 60, 255],
    [L.headAcc]: [255, 160, 40, 255],
    [L.body]: [60, 70, 90, 255],
    [L.skin]: [240, 200, 170, 255]
  }
  for (let i = 0; i < lab.length; i++) {
    const c = colors[lab[i]]
    if (!c) continue
    img.data.set(c, i * 4)
  }
  return img
}

/** Builds one expression overlay later (from the studio) using the stored label map. */
export function buildExpressionLayer(original: Img, labels: Uint8Array, rig: RigConfig, variant: Img, name: string, id: string): BuiltLayer | null {
  const { w, h } = original
  const n = w * h
  const V = alignVariant(original, variant)
  const lowerH = rig.faceRadius.y / 1.1
  const chinY = rig.eyeLine + lowerH
  const ery = lowerH * 1.25
  const headE = ellipseMask(w, h, rig.faceCenter.x, chinY - ery, rig.faceRadius.x * 1.06, ery)
  const hair = maskOf(labels, L.hair)
  const fg = new Uint8Array(n)
  for (let i = 0; i < n; i++) fg[i] = labels[i] !== L.none ? 1 : 0
  const roi = and(dilate(headE, w, h, Math.round(lowerH * 0.15)), rectMask(w, h, 0, 0, w - 1, chinY + lowerH * 0.05))
  let reg = close(and(diffMask(original, V, 22), roi), w, h, 3)
  const cc = components(reg, w, h)
  const keep = new Set(cc.comps.filter((c) => c.area > n * 0.00005).map((c) => c.label))
  reg = new Uint8Array(n)
  for (let i = 0; i < n; i++) if (keep.has(cc.labels[i])) reg[i] = 1
  if (count(reg) < 30) return null
  reg = and(sub(dilate(fillHoles(reg, w, h), w, h, 2), dilate(hair, w, h, 1)), fg)
  const cut = cutout(V, feather(reg, w, h, 2))
  if (!cut) return null
  return {
    meta: { id, name: `表情：${name}`, role: 'expression', expression: name, group: 'head', rect: cut.rect, depth: 0.27, visible: true, opacity: 1 },
    img: cut.img
  }
}
