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
  findShiftEdges,
  makeImg,
  open,
  or,
  pushPull,
  rectMask,
  resizeImg,
  shiftImg,
  sub,
  cloneImg,
  cutoutF,
  inpaintCopy,
  growRegions,
  labelBoundary,
  lumaAt,
  matte,
  smoothAlpha,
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
  /** Eyes with the irises removed (empty whites): the iris becomes a layer that moves with the gaze. */
  eyesEmpty?: Img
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
  /** Where a part that failed should be (white = the part): shown to the image model when it is drawn again. */
  guides?: Record<string, Uint8Array>
}

type Progress = (stage: string, p: number) => void

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

export function classify(pm: Img): Uint8Array {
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
export function majority(lab: Uint8Array, w: number, h: number) {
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
  // background: flood fill from the border by colour similarity — only on a plain backdrop: on scenery it would
  // bite random holes out of the picture, so a scene stays whole (a card that moves as one)
  if (!alphaKnown && plainBorder(img)) {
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
    // enclosed pockets of backdrop (between hair and arms): flat, and matching the backdrop extrapolated into them.
    // White clothes on white paper have shading, so the flatness test keeps them.
    // Skipped on white / near-white paper, where flat white clothing would be indistinguishable from it.
    const bgM = maskOf(lab, L.none)
    const tinted = 765 - (ref[0] + ref[1] + ref[2]) > 45
    if (tinted && count(bgM) > n * 0.05) {
      const Bk = inpaintCopy(img, erode(bgM, w, h, 3), new Uint8Array(n).fill(1))
      const like = new Uint8Array(n)
      for (let i = 0; i < n; i++) {
        if (bgM[i]) continue
        const j = i * 4
        if (Math.abs(img.data[j] - Bk.data[j]) + Math.abs(img.data[j + 1] - Bk.data[j + 1]) + Math.abs(img.data[j + 2] - Bk.data[j + 2]) < 24) like[i] = 1
      }
      const cc = components(like, w, h)
      const s1 = new Float64Array(cc.comps.length + 1)
      const s2 = new Float64Array(cc.comps.length + 1)
      for (let i = 0; i < n; i++) {
        const c = cc.labels[i]
        if (!c) continue
        const l = lumaAt(img, i)
        s1[c] += l
        s2[c] += l * l
      }
      for (const c of cc.comps) {
        if (c.area < n * 0.0008) continue
        const mean = s1[c.label] / c.area
        const sd = Math.sqrt(Math.max(0, s2[c.label] / c.area - mean * mean))
        c.cx = sd // reuse the slot as a flag holder
      }
      const flat = new Set(cc.comps.filter((c) => c.area >= n * 0.0008 && c.cx < 4).map((c) => c.label))
      for (let i = 0; i < n; i++) if (flat.has(cc.labels[i])) lab[i] = L.none
    }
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

function alignVariant(orig: Img, v: Img, edges = false): Img {
  const r = resizeImg(v, orig.w, orig.h)
  const { dx, dy } = edges ? findShiftEdges(orig, r, 12) : findShift(orig, r, 12)
  return shiftImg(r, dx, dy)
}

/** Draw-order tiers used for occlusion rules (lower tiers are extended underneath higher ones). */
const T = { none: 0, body: 1, hairBack: 2, face: 3, hairFront: 4 } as const

/** Occlusion priority for region growing: the occluder owns the shared outline. */
const PRIO: Record<number, number> = {
  [L.none]: 0,
  [L.skin]: 1,
  [L.neck]: 1,
  [L.face]: 2,
  [L.body]: 3,
  [L.eye]: 4,
  [L.brow]: 4,
  [L.mouth]: 4,
  [L.hair]: 5,
  [L.headAcc]: 6
}

/** True when the image border is a plain backdrop (flat colour or smooth gradient), not scenery. */
function plainBorder(img: Img): boolean {
  const { w, h } = img
  const ring: number[] = []
  for (let x = 0; x < w; x++) ring.push(x)
  for (let y = 1; y < h; y++) ring.push(y * w + w - 1)
  for (let x = w - 2; x >= 0; x--) ring.push((h - 1) * w + x)
  for (let y = h - 2; y > 0; y--) ring.push(y * w)
  let calm = 0
  for (let k = 0; k + 4 < ring.length; k++) {
    const a = ring[k] * 4
    const c = ring[k + 4] * 4
    const d = Math.abs(img.data[a] - img.data[c]) + Math.abs(img.data[a + 1] - img.data[c + 1]) + Math.abs(img.data[a + 2] - img.data[c + 2])
    if (d < 12) calm++
  }
  return calm > (ring.length - 4) * 0.85
}

/**
 * Background pixels of the part map that reach the frame through passages at least ~2r px wide.
 * A thin sliver of grey (a mis-painted shirt or zipper touching the background) does not make a region background.
 */
function wideBorderConnected(pmNone: Mask, w: number, h: number, r = 5, recon = r + 3): Mask {
  const n = w * h
  const core = open(pmNone, w, h, r)
  const cc = components(core, w, h)
  const border = new Set<number>()
  for (const c of cc.comps) if (c.x0 === 0 || c.y0 === 0 || c.x1 === w - 1 || c.y1 === h - 1) border.add(c.label)
  let m: Mask = new Uint8Array(n)
  for (let i = 0; i < n; i++) if (border.has(cc.labels[i])) m[i] = 1
  // geodesic reconstruction inside the grey, a few px (gives back the thin margins the opening shaved off)
  for (let k = 0; k < recon; k++) m = and(dilate(m, w, h, 1), pmNone)
  return m
}

/** Dark pixels (lineart) relative to a reference luminance. */
function lineMask(img: Img, region: Mask, thr: number): Mask {
  const m = new Uint8Array(region.length)
  for (let i = 0; i < m.length; i++) if (region[i] && lumaAt(img, i) < thr) m[i] = 1
  return m
}

function meanLuma(img: Img, m: Mask) {
  let s = 0
  let k = 0
  for (let i = 0; i < m.length; i++)
    if (m[i]) {
      s += lumaAt(img, i)
      k++
    }
  return k ? s / k : 128
}

/** Hands dark outline pixels at a tier border to the higher (front) tier, a few px deep. */
function giveLinesUp(img: Img, tier: Uint8Array, w: number, h: number, thr: number, iters = 3) {
  for (let it = 0; it < iters; it++) {
    const next = tier.slice()
    let changed = 0
    for (let y = 1; y < h - 1; y++)
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x
        const t = tier[i]
        if (t === T.none || lumaAt(img, i) >= thr) continue
        const up = Math.max(tier[i - 1], tier[i + 1], tier[i - w], tier[i + w])
        if (up > t) {
          next[i] = up
          changed++
        }
      }
    tier.set(next)
    if (!changed) break
  }
}

export async function buildModel(input: BuildInput, progress: Progress = () => {}): Promise<BuildResult> {
  const notes: string[] = []
  const O = input.original
  const { w, h } = O
  const n = w * h
  const ALL = new Uint8Array(n).fill(1)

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
    const pm = alignVariant(O, input.partmap, true)
    lab = majority(classify(pm), w, h)
    const pmNone = maskOf(lab, L.none)
    const bgConn = alphaKnown ? pmNone : wideBorderConnected(pmNone, w, h)
    // local backdrop model: smooth extrapolation of confident background (handles gradients and soft lighting)
    const plain = !alphaKnown && plainBorder(O)
    if (!alphaKnown && !plain) notes.push('busy-background')
    let bgLike: Mask | null = null
    if (plain) {
      const sure = erode(bgConn, w, h, 6)
      if (count(sure) > n * 0.02) {
        const Bk = inpaintCopy(O, sure, new Uint8Array(n).fill(1))
        bgLike = new Uint8Array(n)
        for (let i = 0; i < n; i++) {
          const j = i * 4
          const d = Math.abs(O.data[j] - Bk.data[j]) + Math.abs(O.data[j + 1] - Bk.data[j + 1]) + Math.abs(O.data[j + 2] - Bk.data[j + 2])
          if (d < 36) bgLike[i] = 1
        }
      }
    }
    // scenery backdrop: grey that is boxed in by the character (fg left and right, above and below — a V-neck the
    // part map forgot to paint) and looks nothing like the scenery extrapolated into it is foreground
    let busyFg: Mask | null = null
    if (!alphaKnown && !bgLike) {
      const boxed = new Uint8Array(n)
      {
        const lr = new Uint8Array(n)
        for (let y = 0; y < h; y++) {
          let seen = false
          for (let x = 0; x < w; x++) {
            const i = y * w + x
            if (!pmNone[i]) seen = true
            else if (seen) lr[i] = 1
          }
          seen = false
          for (let x = w - 1; x >= 0; x--) {
            const i = y * w + x
            if (!pmNone[i]) seen = true
            else if (!seen) lr[i] = 0
          }
        }
        for (let x = 0; x < w; x++) {
          let seen = false
          const ud = new Uint8Array(h)
          for (let y = 0; y < h; y++) {
            const i = y * w + x
            if (!pmNone[i]) seen = true
            else if (seen) ud[y] = 1
          }
          seen = false
          for (let y = h - 1; y >= 0; y--) {
            const i = y * w + x
            if (!pmNone[i]) seen = true
            else if (seen && ud[y] && lr[i]) boxed[i] = 1
          }
        }
      }
      const outer = and(pmNone, sub(new Uint8Array(n).fill(1), boxed))
      busyFg = new Uint8Array(n)
      if (count(outer) > n * 0.02) {
        const Bs = inpaintCopy(O, erode(outer, w, h, 3), new Uint8Array(n).fill(1))
        const dOuter = distanceFrom(outer, w, h)
        const cand = new Uint8Array(n)
        for (let i = 0; i < n; i++) {
          if (!boxed[i] || dOuter[i] <= 6) continue
          const j = i * 4
          const d = Math.abs(O.data[j] - Bs.data[j]) + Math.abs(O.data[j + 1] - Bs.data[j + 1]) + Math.abs(O.data[j + 2] - Bs.data[j + 2])
          if (d > 60) cand[i] = 1
        }
        const cc = components(close(cand, w, h, 2), w, h)
        const keep = new Set(cc.comps.filter((c) => c.area > n * 0.0005).map((c) => c.label))
        let m: Mask = new Uint8Array(n)
        for (let i = 0; i < n; i++) if (keep.has(cc.labels[i])) m[i] = 1
        for (let k = 0; k < 9; k++) m = and(dilate(m, w, h, 1), boxed)
        // then flood outwards through grey that still does not look like the scenery (collar tips near the edge)
        if (keep.size) {
          const unlike = new Uint8Array(n)
          for (let i = 0; i < n; i++) {
            if (!pmNone[i]) continue
            const j = i * 4
            if (Math.abs(O.data[j] - Bs.data[j]) + Math.abs(O.data[j + 1] - Bs.data[j + 1]) + Math.abs(O.data[j + 2] - Bs.data[j + 2]) > 45) unlike[i] = 1
          }
          for (let k = 0; k < 24; k++) m = or(m, and(dilate(m, w, h, 1), unlike))
        }
        busyFg = m
        if (keep.size) notes.push('partmap-grey-fixed')
      }
    }
    // background = grey that reaches the frame, confirmed by the image where the backdrop is plain
    // (a zipper or a dark strand painted grey is not a hole); enclosed grey only where the backdrop shows through
    const nearBg = bgLike ? dilate(and(bgLike, bgConn), w, h, 2) : null
    for (let i = 0; i < n; i++) {
      if (lab[i] !== L.none) continue
      let bg: boolean
      if (alphaKnown) bg = O.data[i * 4 + 3] < 128
      else if (!bgLike) bg = bgConn[i] === 1 && !busyFg![i]
      else bg = bgConn[i] ? nearBg![i] === 1 : bgLike[i] === 1
      if (!bg) lab[i] = L.unknown
    }
    // part map slightly too fat: backdrop-coloured pixels right next to the background are background
    if (bgLike) {
      const nearNone = dilate(maskOf(lab, L.none), w, h, 4)
      for (let i = 0; i < n; i++) if (bgLike[i] && nearNone[i] && lab[i] !== L.none && lumaAt(O, i) > 60) lab[i] = L.none
    }
    // tiny islands -> unknown
    for (const id of [L.hair, L.face, L.neck, L.eye, L.brow, L.mouth, L.headAcc, L.body, L.skin]) {
      const m = maskOf(lab, id)
      const cc = components(m, w, h)
      const small = new Set(cc.comps.filter((c) => c.area < Math.max(12, n * 0.00002)).map((c) => c.label))
      if (small.size) for (let i = 0; i < n; i++) if (cc.labels[i] && small.has(cc.labels[i])) lab[i] = L.unknown
    }
    // snap every label border onto the drawing: re-decide a 2px band around borders by region growing
    const band = labelBoundary(lab, w, h, 2)
    for (let i = 0; i < n; i++) if (band[i]) lab[i] = L.unknown
    growRegions(O, lab, L.unknown, PRIO)
    for (let i = 0; i < n; i++) if (lab[i] === L.unknown) lab[i] = L.none
    if (alphaKnown) for (let i = 0; i < n; i++) if (O.data[i * 4 + 3] < 16) lab[i] = L.none
    // gaps between hair strands that the part map painted as hair: backdrop-coloured pockets ringed by lineart
    if (bgLike) {
      const pocket = new Uint8Array(n)
      for (let i = 0; i < n; i++) if (lab[i] === L.hair && bgLike[i]) pocket[i] = 1
      const cc = components(pocket, w, h)
      const dark = new Uint32Array(cc.comps.length + 1)
      const edge = new Uint32Array(cc.comps.length + 1)
      const touch = new Uint8Array(cc.comps.length + 1)
      for (let i = 0; i < n; i++) {
        if (pocket[i]) continue
        const x = i % w
        const y = (i / w) | 0
        const nb = [x > 0 ? cc.labels[i - 1] : 0, x < w - 1 ? cc.labels[i + 1] : 0, y > 0 ? cc.labels[i - w] : 0, y < h - 1 ? cc.labels[i + w] : 0]
        const s = nb.find((v) => v > 0)
        if (!s) continue
        edge[s]++
        if (lumaAt(O, i) < 110) dark[s]++
        if (lab[i] === L.none) touch[s] = 1
      }
      // dark hair has backdrop-coloured highlights ringed by dark hair: there only pockets open to the background count
      const lightHair = meanLuma(O, maskOf(lab, L.hair)) > 110
      const holes = new Set(cc.comps.filter((c) => c.area >= 5 && (touch[c.label] === 1 || (lightHair && dark[c.label] > edge[c.label] * 0.3))).map((c) => c.label))
      if (holes.size) for (let i = 0; i < n; i++) if (holes.has(cc.labels[i])) lab[i] = L.none
    }
  } else {
    notes.push('partmap-missing')
    lab = labelsFromAnalysis(O, input.analysis, alphaKnown)
  }
  progress('labels', 0.2)

  // ---------- 2. alpha matte + colour decontamination ----------
  const fg = new Uint8Array(n)
  for (let i = 0; i < n; i++) fg[i] = lab[i] !== L.none ? 1 : 0
  let C: Img
  if (!alphaKnown) {
    const m = matte(O, fg, 3)
    C = m.color
    let soft = 0
    for (let i = 0; i < n; i++) {
      C.data[i * 4 + 3] = Math.round(m.alpha[i] * 255)
      if (m.alpha[i] > 0 && lab[i] === L.none) {
        lab[i] = L.unknown
        soft++
      } else if (m.alpha[i] === 0 && lab[i] !== L.none) lab[i] = L.none
    }
    // soft edge pixels outside the label map join the neighbouring part
    if (soft) {
      growRegions(O, lab, L.unknown, PRIO)
      for (let i = 0; i < n; i++) if (lab[i] === L.unknown) lab[i] = L.none
    }
  } else C = cloneImg(O)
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

  const ery = lowerH * 1.25
  const headE = ellipseMask(w, h, faceCx, chinY - ery, (faceW / 2) * 1.06, ery)
  const bangsCut = eyeLine + lowerH * 0.4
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

  // ---------- 3b. hair: split into strands along the lineart, then front / back ----------
  const hairLuma = meanLuma(O, hair)
  const lineThr = Math.max(28, Math.min(95, hairLuma * 0.55))
  // hair lying over the face: everything the closed face silhouette encloses
  const faceHull = and(close(or(faceAll, maskOf(lab, L.brow)), w, h, Math.max(4, Math.round(faceW * 0.12))), dilate(headE, w, h, 4))
  const frontZone = or(and(headE, rectMask(w, h, 0, 0, w - 1, bangsCut)), faceHull)
  const hairLines = lineMask(O, hair, lineThr)
  const strands = components(sub(hair, hairLines), w, h)
  const zoneHits = new Float64Array(strands.comps.length + 1)
  const faceHits = new Float64Array(strands.comps.length + 1)
  for (let i = 0; i < n; i++) {
    const s = strands.labels[i]
    if (!s) continue
    if (frontZone[i]) zoneHits[s]++
    if (faceHull[i] && i / w > eyeLine - lowerH * 0.2) faceHits[s]++
  }
  // a strand lying over the cheeks that hangs down (side lock) moves as one piece in front of the face;
  // a strand spanning more than the face is a merged back-hair mass and is never taken whole
  const sideLock = (s: number) => {
    const c = strands.comps[s - 1]
    return faceHits[s] > Math.max(30, c.area * 0.04) && c.x1 - c.x0 < faceW * 0.7 && c.area < n * 0.03
  }
  const hairTier = new Uint8Array(n) // 0 = not hair, 1 = back, 2 = front, 3 = undecided line
  for (let i = 0; i < n; i++) {
    if (!hair[i]) continue
    const s = strands.labels[i]
    if (!s) {
      hairTier[i] = 3
      continue
    }
    const c = strands.comps[s - 1]
    const frac = zoneHits[s] / c.area
    // whole strand when it clearly belongs to one side; otherwise fall back to the geometric zone
    hairTier[i] = frac >= 0.45 || sideLock(s) ? 2 : frac <= 0.05 ? 1 : frontZone[i] ? 2 : 1
  }
  {
    // lines between strands take the side of their neighbours (front wins ties: it is the occluder)
    const tmp = new Uint8Array(n)
    for (let i = 0; i < n; i++) tmp[i] = hairTier[i] === 0 ? 0 : hairTier[i] === 3 ? 255 : hairTier[i] === 2 ? 2 : 1
    growRegions(O, tmp, 255, { 0: 0, 1: 1, 2: 2 }, 256)
    for (let i = 0; i < n; i++) if (hair[i]) hairTier[i] = tmp[i] === 2 ? 2 : 1
  }
  let hairFront = new Uint8Array(n)
  for (let i = 0; i < n; i++) if (hairTier[i] === 2) hairFront[i] = 1
  {
    const cc = components(hairFront, w, h)
    const keep = new Set(cc.comps.filter((c) => c.area > n * 0.0003).map((c) => c.label))
    hairFront = new Uint8Array(n)
    for (let i = 0; i < n; i++) if (keep.has(cc.labels[i])) hairFront[i] = 1
  }
  const hairBack = sub(hair, hairFront)
  progress('geometry', 0.4)

  // ---------- 4. eyes / mouth / expressions ----------
  const closedV = input.eyesClosed ? alignVariant(O, input.eyesClosed) : null
  const openV = input.mouthOpen ? alignVariant(O, input.mouthOpen) : null
  const halfV = input.mouthHalf ? alignVariant(O, input.mouthHalf) : null
  const emptyV = input.eyesEmpty ? alignVariant(O, input.eyesEmpty) : null
  const dClosed = closedV ? diffMask(O, closedV, 26) : null
  const frontD = dilate(hairFront, w, h, 1)

  if (eyes.length < 2 && dClosed) {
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
      const cc = components(dd, w, h)
      const near = dilate(comp, w, h, Math.max(6, chh * 0.5))
      const keep = new Set<number>()
      for (let i = 0; i < n; i++) if (cc.labels[i] && near[i]) keep.add(cc.labels[i])
      for (let i = 0; i < n; i++) if (keep.has(cc.labels[i])) reg[i] = 1
    }
    reg = and(fillHoles(close(reg, w, h, 2), w, h), roi)
    reg = sub(dilate(reg, w, h, 1), frontD)
    eyeRegions.push(and(reg, fg))
  })

  let mouthRegion: Mask | null = null
  {
    const mcc = components(maskOf(lab, L.mouth), w, h)
    const mc = mcc.comps.filter((c) => c.cy > eyeLine && c.cy < chinY + lowerH * 0.2).sort((a, b) => b.area - a.area)[0]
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
      mouthRegion = and(sub(dilate(reg, w, h, 2), frontD), fg)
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
    reg = and(sub(dilate(fillHoles(reg, w, h), w, h, 2), frontD), fg)
    exprRegions.push({ name: ex.name, region: reg, img: V })
  }
  progress('features', 0.6)

  // ---------- 5. tiers: who is in front of whom, outlines go to the front tier ----------
  const tier = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    const v = lab[i]
    if (v === L.none) continue
    if (hairFront[i]) tier[i] = T.hairFront
    else if (v === L.hair) tier[i] = T.hairBack
    else if (v === L.face || v === L.eye || v === L.mouth || v === L.brow || v === L.headAcc) tier[i] = T.face
    else tier[i] = T.body
  }
  // accessories ride on what they are fastened to: a ribbon tied into the back hair or a twin tail moves with the
  // hair (and its physics), one sitting on the face/bangs moves with the face
  {
    const acc = maskOf(lab, L.headAcc)
    const cc = components(acc, w, h)
    const toBack = new Float64Array(cc.comps.length + 1)
    const toFace = new Float64Array(cc.comps.length + 1)
    const ring = sub(dilate(acc, w, h, 3), acc)
    const near = new Int32Array(n)
    // nearest accessory component for ring pixels
    for (let i = 0; i < n; i++) if (cc.labels[i]) near[i] = cc.labels[i]
    for (let k = 0; k < 3; k++)
      for (let y = 1; y < h - 1; y++)
        for (let x = 1; x < w - 1; x++) {
          const i = y * w + x
          if (near[i] || !ring[i]) continue
          near[i] = near[i - 1] || near[i + 1] || near[i - w] || near[i + w]
        }
    for (let i = 0; i < n; i++) {
      if (!ring[i] || !near[i]) continue
      if (tier[i] === T.hairBack) toBack[near[i]]++
      else if (tier[i] === T.face || tier[i] === T.hairFront) toFace[near[i]]++
    }
    for (let i = 0; i < n; i++) {
      const c = cc.labels[i]
      if (c && toBack[c] > toFace[c] * 1.5) tier[i] = T.hairBack
    }
  }
  giveLinesUp(O, tier, w, h, Math.max(40, lineThr))
  const tierMask = (t: number) => {
    const m = new Uint8Array(n)
    for (let i = 0; i < n; i++) if (tier[i] === t) m[i] = 1
    return m
  }
  const bodyT = tierMask(T.body)
  const backT = tierMask(T.hairBack)
  const faceT = tierMask(T.face)
  const frontT = tierMask(T.hairFront)
  const bg = maskOf(lab, L.none)
  const above = (t: number) => {
    const m = new Uint8Array(n)
    for (let i = 0; i < n; i++) if (tier[i] > t) m[i] = 1
    return m
  }
  // every lower tier continues ~2px under the tiers above it, so anti-aliased edges never show a seam
  const RING = 2
  const ring = (own: Mask, t: number) => and(dilate(own, w, h, RING), above(t))

  // ---------- 6. face layer: skin under bangs/side locks and under the eyes/mouth ----------
  const featureMask = eyeRegions.reduce((acc, m) => or(acc, m), mouthRegion ?? new Uint8Array(n))
  // skin only reaches up to a plausible hairline; above it the back-hair fill shows when the bangs swing
  let skinTop = chinY
  for (let i = 0; i < n; i++) if (faceSkin[i] && faceCC.labels[i] === mainFace?.label) skinTop = Math.min(skinTop, (i / w) | 0)
  const hairline = Math.min(skinTop, eyeLine - lowerH * 0.85)
  const underFront = sub(and(and(frontT, or(headE, dilate(faceHull, w, h, 3))), rectMask(w, h, 0, hairline, w - 1, h - 1)), dilate(backT, w, h, 3))
  const faceFill = or(or(featureMask, underFront), ring(faceT, T.face))
  const faceImg = cloneImg(C)
  {
    const known = new Uint8Array(n)
    const er = erode(faceSkin, w, h, 2)
    const featD = dilate(featureMask, w, h, 3)
    for (let i = 0; i < n; i++) known[i] = er[i] && !featD[i] && lumaAt(O, i) > 95 ? 1 : 0
    if (count(known) > 50) pushPull(faceImg, known, faceFill)
    for (let i = 0; i < n; i++) if (faceFill[i]) faceImg.data[i * 4 + 3] = 255
  }
  const faceLayerMask = or(faceT, faceFill)
  progress('inpaint', 0.68)

  // ---------- 7. back hair: hair continues behind the head so turning never opens a hole ----------
  const hairHull = fillHoles(close(or(or(hair, faceAll), maskOf(lab, L.headAcc)), w, h, 6), w, h)
  const behindHead = and(and(dilate(headE, w, h, Math.round(lowerH * 0.12)), hairHull), rectMask(w, h, 0, 0, w - 1, chinY + lowerH * 0.15))
  // only the part of an accessory that lies over hair gets hair painted behind it; the part sticking out into the
  // background stays empty, or a hair-coloured copy of its silhouette shows when the head turns
  // (a ribbon tail lying across a strand is bridged by the closing; wings sticking out past the hair are not)
  const hairOnlyHull = fillHoles(close(or(hair, faceAll), w, h, Math.max(8, Math.round(faceW * 0.07))), w, h)
  const accOnHair = and(maskOf(lab, L.headAcc), hairOnlyHull)
  const backFill = or(or(sub(and(behindHead, or(faceT, frontT)), backT), accOnHair), ring(backT, T.hairBack))
  // (accOnHair also covers accessories now in the back tier: their pixels go to the 髪飾り layer, hair goes here)
  const backImg = cloneImg(C)
  {
    // extrapolate from the hair's colour, not its lineart: a fill seeded by outlines reads as a dark ghost of
    // whatever covered it (a ribbon's silhouette showing up behind the ribbon on a head turn)
    const er = erode(backT, w, h, 1)
    const known = new Uint8Array(n)
    for (let i = 0; i < n; i++) if (er[i] && lumaAt(O, i) >= lineThr + 15) known[i] = 1
    if (count(known) > 50) pushPull(backImg, known, backFill)
    for (let i = 0; i < n; i++) if (backFill[i]) backImg.data[i * 4 + 3] = 255
  }
  const backLayerMask = or(backT, backFill)
  progress('inpaint', 0.76)

  // ---------- 8. body: continues under hair and up under the chin ----------
  const bodyImg = cloneImg(C)
  const bodyFill = new Uint8Array(n)
  // row spans of the main body piece only (stray edge pixels must not stretch the fill sideways)
  const bodyCore = (() => {
    const cc = components(open(bodyT, w, h, 2), w, h)
    const keep = new Set(cc.comps.filter((c) => c.area > n * 0.01).map((c) => c.label))
    const m = new Uint8Array(n)
    for (let i = 0; i < n; i++) if (keep.has(cc.labels[i])) m[i] = 1
    return m
  })()
  if (bodyBB) {
    for (let y = bodyBB.y; y < bodyBB.y + bodyBB.h; y++) {
      let a = -1
      let b = -1
      for (let x = 0; x < w; x++) {
        if (bodyCore[y * w + x]) {
          if (a < 0) a = x
          b = x
        }
      }
      if (a < 0) continue
      for (let x = a; x <= b; x++) {
        const i = y * w + x
        if (tier[i] > T.body) bodyFill[i] = 1
      }
    }
  }
  const neckFill = new Uint8Array(n)
  if (neckBB) {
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
      for (let y = top; y < neckBB.y + 2; y++) for (let x = a; x <= b; x++) if (tier[y * w + x] !== T.body || !neck[y * w + x]) neckFill[y * w + x] = 1
    }
  }
  {
    const fillAll = or(or(bodyFill, ring(bodyT, T.body)), neckFill)
    const known = sub(erode(bodyT, w, h, 1), fillAll)
    if (count(known) > 50) pushPull(bodyImg, known, sub(fillAll, neckFill))
    // the neck extension is skin: extrapolate from neck pixels only (not from the collar or the choker)
    const neckKnown = sub(erode(neck, w, h, 2), neckFill)
    if (count(neckKnown) > 20) pushPull(bodyImg, neckKnown, neckFill)
    for (let i = 0; i < n; i++) if (fillAll[i]) bodyImg.data[i * 4 + 3] = 255
    for (let i = 0; i < n; i++) bodyFill[i] = fillAll[i]
  }
  const bodyMask = or(bodyT, bodyFill)
  progress('inpaint', 0.84)

  // ---------- 9. cut layers ----------
  const layers: BuiltLayer[] = []
  let seq = 0
  const push = (name: string, role: LayerRole, group: MbLayer['group'], src: Img, alpha: Float32Array, depth: number, extra: Partial<MbLayer> = {}) => {
    const cut = cutoutF(src, alpha)
    if (!cut) return null
    const meta: Omit<MbLayer, 'image'> = { id: `${role}-${seq++}`, name, role, group, rect: cut.rect, depth, visible: true, opacity: 1, ...extra }
    layers.push({ meta, img: cut.img })
    return meta
  }
  // tier layers: anti-aliased against tiers below; against the background the matte alpha (in src) decides
  const tierAlpha = (m: Mask) => {
    const s = smoothAlpha(or(m, bg), w, h, 0.85, 2.2)
    for (let i = 0; i < n; i++) if (!m[i]) s[i] = 0
    return s
  }
  // overlays live inside the face: a slightly softer edge hides small misalignment of the AI variants
  const overlayAlpha = (m: Mask) => smoothAlpha(m, w, h, 1.1, 1.8)

  push('体', 'body', 'body', bodyImg, tierAlpha(bodyMask), 0)

  const hairBB = bbox(hair, w, h)
  const chainsFor = (mask: Mask, rootY: number) => {
    let lx = 0
    let ln = 0
    let rx = 0
    let rn = 0
    for (let i = 0; i < n; i++)
      if (mask[i] && i / w > chinY) {
        const x = i % w
        if (x < faceCx) (lx += x), ln++
        else (rx += x), rn++
      }
    return { ln, rn, lx: ln ? lx / ln : faceCx - faceW * 0.6, rx: rn ? rx / rn : faceCx + faceW * 0.6, rootY }
  }
  const hairBottom = hairBB ? hairBB.y + hairBB.h : chinY
  const hairLen = Math.max(lowerH, hairBottom - eyeLine)
  const bc = chainsFor(hairBack, eyeLine)
  // a character with no hair (an animal mascot): what is here is the back of the head and its ears, which move with
  // the face (with a back-hair parallax and sway they would come apart from it as a second outline)
  const noHair = count(hair) < n * 0.002
  if (noHair) push('頭の後ろ', 'extra', 'head', backImg, tierAlpha(backLayerMask), 0, {})
  else push('後ろ髪', 'hairBack', 'head', backImg, tierAlpha(backLayerMask), -0.3, {
    physics: {
      chains: [
        { root: { x: faceCx - faceW * 0.4, y: eyeLine }, length: hairLen, anchorX: bc.lx },
        { root: { x: faceCx + faceW * 0.4, y: eyeLine }, length: hairLen, anchorX: bc.rx }
      ],
      stiffness: 0.5,
      damping: 0.5,
      amount: 1
    }
  })

  // accessories fastened to the back hair: own layer over it, same swing (the hair under them is painted in)
  const accBack = and(backT, maskOf(lab, L.headAcc))
  if (count(accBack) > n * 0.0002) {
    const hb = layers.find((l) => l.meta.role === 'hairBack')?.meta
    push('髪飾り', 'hairAcc', 'head', C, tierAlpha(accBack), -0.3, hb?.physics ? { physics: structuredClone(hb.physics) } : {})
  }

  push('顔', 'face', 'head', faceImg, tierAlpha(faceLayerMask), 0)

  eyeRegions.forEach((reg, i) => {
    const side = i === 0 ? 'L' : 'R'
    if (closedV) push(side === 'L' ? '目閉じ（左）' : '目閉じ（右）', 'eyeClosed', 'head', closedV, overlayAlpha(reg), 0.28, { side })
  })
  eyeRegions.forEach((reg, i) => {
    const side = i === 0 ? 'L' : 'R'
    // dot eyes (a mascot's solid dark ovals) have no white to look around in: an "empty eye" drawn for them is a new,
    // different eye. They stay whole (they still blink).
    let dots = false
    {
      const bb = bbox(reg, w, h)
      if (bb) {
        let x0 = w, y0 = h, x1 = -1, y1 = -1, dk = 0
        for (let y = bb.y; y < bb.y + bb.h; y++)
          for (let x = bb.x; x < bb.x + bb.w; x++) {
            const i = y * w + x
            if (!reg[i] || lumaAt(O, i) >= 80) continue
            dk++
            if (x < x0) x0 = x
            if (x > x1) x1 = x
            if (y < y0) y0 = y
            if (y > y1) y1 = y
          }
        const boxA = x1 >= x0 ? (x1 - x0 + 1) * (y1 - y0 + 1) : 0
        dots = boxA > 30 && dk / boxA > 0.6
      }
    }
    if (dots) notes.push('dot-eyes:' + side)
    const g = emptyV && !dots ? splitIris(C, emptyV, reg, w, h) : null
    if (g) {
      // eye socket with an empty white, the white as a stencil mask, the iris on top clipped to it
      push(side === 'L' ? '目（左）' : '目（右）', 'eye', 'head', g.socket, overlayAlpha(reg), 0.28, { side })
      push(side === 'L' ? '白目（左）' : '白目（右）', 'eyeMask', 'head', g.socket, g.white, 0.28, { side })
      push(side === 'L' ? '瞳（左）' : '瞳（右）', 'iris', 'head', g.irisImg, smoothAlpha(g.iris, w, h, 0.8, 2), 0.28, { side })
      return
    }
    if (emptyV && !dots) notes.push('iris-split-failed:' + side)
    push(side === 'L' ? '目（左）' : '目（右）', 'eye', 'head', C, overlayAlpha(reg), 0.28, { side })
  })
  if (mouthRegion) {
    push('口', 'mouth', 'head', C, overlayAlpha(mouthRegion), 0.26)
    if (halfV) push('口（半開き）', 'mouthHalf', 'head', halfV, overlayAlpha(mouthRegion), 0.26)
    if (openV) push('口（開き）', 'mouthOpen', 'head', openV, overlayAlpha(mouthRegion), 0.26)
  }
  for (const ex of exprRegions)
    for (const part of splitExpression(ex.region, eyeRegions, mouthRegion, w, h, lowerH))
      push(part.name ? `表情：${ex.name}（${part.name}）` : `表情：${ex.name}`, 'expression', 'head', ex.img, smoothAlpha(part.mask, w, h, 1.4, 1.6), 0.27, {
        expression: ex.name,
        ...(part.part ? { exprPart: part.part } : {}),
        ...(part.side ? { side: part.side } : {})
      })

  const hfBB = bbox(frontT, w, h)
  if (hfBB && count(frontT) > n * 0.001) {
    const fc = chainsFor(frontT, eyeLine)
    const bangsLen = Math.max(20, Math.min(hfBB.y + hfBB.h, bangsCut) - hfBB.y)
    const chains = [{ root: { x: faceCx, y: hfBB.y }, length: bangsLen, anchorX: faceCx }]
    // side locks hanging below the chin swing on their own strands
    const sideLen = Math.max(lowerH, hfBB.y + hfBB.h - eyeLine)
    if (fc.ln > n * 0.0005) chains.push({ root: { x: faceCx - faceW * 0.45, y: eyeLine }, length: sideLen, anchorX: fc.lx })
    if (fc.rn > n * 0.0005) chains.push({ root: { x: faceCx + faceW * 0.45, y: eyeLine }, length: sideLen, anchorX: fc.rx })
    push('前髪', 'hairFront', 'head', C, tierAlpha(frontT), 0.5, {
      physics: { chains, stiffness: 0.75, damping: 0.6, amount: chains.length > 1 ? 0.7 : 0.45 }
    })
  } else notes.push('no-bangs')

  const lenRatio = hairLen / h
  rig.hair.amount = lenRatio > 0.5 ? 1 : lenRatio > 0.25 ? 0.8 : 0.55
  if (input.analysis?.energy != null) rig.idle.motion = 0.6 + Math.min(1, Math.max(0, input.analysis.energy)) * 0.8
  progress('done', 1)

  return { width: w, height: h, layers, rig, labels: lab, character: C, notes }
}

/**
 * Splits an expression's changed region into the eyes, the mouth and the rest, so blinking, gaze-free eyes and
 * talking keep working while the expression is on (a single face overlay freezes the eyes and the mouth).
 */
export function splitExpression(reg: Mask, eyes: Mask[], mouth: Mask | null, w: number, h: number, lowerH: number) {
  const parts: { mask: Mask; part?: 'eye' | 'mouth' | 'face'; side?: 'L' | 'R'; name?: string }[] = []
  if (eyes.length !== 2) return [{ mask: reg }]
  let rest = reg
  eyes.forEach((e, i) => {
    const bb = bbox(e, w, h)
    if (!bb) return
    // the eye zone: the eye and a margin, but not up into the brow (brows stay on the 'face' piece)
    const zone = rectMask(w, h, bb.x - bb.w * 0.25, bb.y - bb.h * 0.15, bb.x + bb.w * 1.25, bb.y + bb.h * 1.3)
    const m = or(and(reg, zone), e)
    parts.push({ mask: m, part: 'eye', side: i === 0 ? 'L' : 'R', name: i === 0 ? '左目' : '右目' })
    rest = sub(rest, m)
  })
  if (mouth && count(mouth)) {
    const zone = and(dilate(mouth, w, h, Math.round(lowerH * 0.14)), reg)
    const m = or(zone, mouth)
    parts.push({ mask: m, part: 'mouth', name: '口' })
    rest = sub(rest, m)
  }
  const cc = components(rest, w, h)
  const keep = new Set(cc.comps.filter((c) => c.area >= 40).map((c) => c.label))
  const r: Mask = new Uint8Array(w * h)
  for (let i = 0; i < r.length; i++) if (keep.has(cc.labels[i])) r[i] = 1
  if (count(r) >= 40) parts.push({ mask: r, part: 'face', name: '眉・ほお' })
  return parts
}

/**
 * Splits one open eye into socket / white / iris using the "empty eyes" variant: the iris is what changed and turned
 * white. The iris is completed upward (the lid hides its top) so a downward glance shows no flat cut.
 */
function splitIris(C: Img, E: Img, reg: Mask, w: number, h: number): { socket: Img; white: Float32Array; iris: Mask; irisImg: Img } | null {
  const n = w * h
  // skin around the eye: pale anime skin is almost white, so the white of the eye is told apart from it by colour
  const ring = sub(dilate(reg, w, h, 4), reg)
  const sk: number[][] = [[], [], []]
  for (let i = 0; i < n; i++) if (ring[i] && C.data[i * 4 + 3] > 200) for (let c = 0; c < 3; c++) sk[c].push(C.data[i * 4 + c])
  const skin = sk.map((a) => (a.length ? a.sort((p, q) => p - q)[a.length >> 1] : 255))
  const whiteish = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    if (!reg[i]) continue
    const j = i * 4
    const r = E.data[j]
    const g = E.data[j + 1]
    const b = E.data[j + 2]
    const mx = Math.max(r, g, b)
    const fromSkin = Math.abs(r - skin[0]) + Math.abs(g - skin[1]) + Math.abs(b - skin[2])
    if (r * 0.3 + g * 0.59 + b * 0.11 > 140 && mx - Math.min(r, g, b) < 70 && fromSkin > 36) whiteish[i] = 1
  }
  // the upper lash line of the illustration bounds the opening: per column, the first run of very dark pixels from
  // the top of the eye box. The model may redraw the lash a little higher, and that sliver must not count as eye.
  const rb = bbox(reg, w, h)!
  const below = new Uint8Array(n)
  for (let x = rb.x; x < rb.x + rb.w; x++) {
    let lim = -1
    let inRun = false
    for (let y = rb.y; y < rb.y + rb.h * 0.65; y++) {
      const i = y * w + x
      const j = i * 4
      const dark = reg[i] && C.data[j] * 0.3 + C.data[j + 1] * 0.59 + C.data[j + 2] * 0.11 < 55
      if (dark) inRun = true
      else if (inRun) {
        lim = y
        break
      }
    }
    for (let y = lim < 0 ? rb.y : lim; y < rb.y + rb.h; y++) below[y * w + x] = 1
  }
  const d = and(and(and(diffMask(C, E, 30), reg), dilate(whiteish, w, h, 1)), below)
  const cc = components(close(d, w, h, 2), w, h)
  const big = cc.comps.sort((a, b) => b.area - a.area)[0]
  const regN = count(reg)
  if (!big || big.area < 30 || big.area > regN * 0.8) return null
  let iris: Mask = new Uint8Array(n)
  for (let i = 0; i < n; i++) if (cc.labels[i] === big.label) iris[i] = 1
  iris = fillHoles(iris, w, h)
  // the sclera's soft shadow beside the iris also differs from the empty eye; keep only the strongly changed core
  // so the moving iris does not drag grey wings along (the ellipse below restores its round shape)
  {
    const core = and(iris, diffMask(C, E, 60))
    const kc = components(close(core, w, h, 1), w, h)
    const kb = kc.comps.sort((a, b) => b.area - a.area)[0]
    if (kb && kb.area > big.area * 0.35) {
      const m: Mask = new Uint8Array(n)
      for (let i = 0; i < n; i++) if (kc.labels[i] === kb.label) m[i] = 1
      // the core plus the softer iris rim right next to it (highlights, the pale lower iris), not the far wings
      iris = fillHoles(or(m, and(iris, dilate(m, w, h, 3))), w, h)
    }
  }
  // opening = the empty eye's white (incl. the soft shadow under the lid) plus where the iris was, one blob
  const whiteSoft = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    if (!reg[i]) continue
    const j = i * 4
    const r = E.data[j]
    const g = E.data[j + 1]
    const b = E.data[j + 2]
    const fromSkin = Math.abs(r - skin[0]) + Math.abs(g - skin[1]) + Math.abs(b - skin[2])
    if (r * 0.3 + g * 0.59 + b * 0.11 > 110 && Math.max(r, g, b) - Math.min(r, g, b) < 80 && fromSkin > 28) whiteSoft[i] = 1
  }
  // grow from the clear white into the soft shadow by a few px only: eyelid shading above the lash line is
  // greyish too, and must not become part of the opening
  let grown = or(whiteish, iris)
  for (let k = 0; k < 3; k++) grown = or(grown, and(dilate(grown, w, h, 1), whiteSoft))
  let white = fillHoles(close(grown, w, h, 2), w, h)
  {
    const wc = components(white, w, h)
    const keep = new Set<number>()
    for (let i = 0; i < n; i++) if (iris[i] && wc.labels[i]) keep.add(wc.labels[i])
    white = new Uint8Array(n)
    for (let i = 0; i < n; i++) if (keep.has(wc.labels[i])) white[i] = 1
  }
  white = and(and(white, reg), below)
  // socket: the empty eyes across the whole opening and a little beyond, so nothing of the old iris stays behind
  // when the iris moves (a leftover rim reads as a second iris); elsewhere the illustration as drawn
  const socket = cloneImg(C)
  const soft = smoothAlpha(dilate(white, w, h, 2), w, h, 1, 1.6)
  for (let i = 0; i < n; i++) {
    const t = soft[i]
    if (!t) continue
    const j = i * 4
    for (let c = 0; c < 3; c++) socket.data[j + c] = C.data[j + c] * (1 - t) + E.data[j + c] * t
    socket.data[j + 3] = Math.max(C.data[j + 3], 255 * t)
  }
  // iris completed to an ellipse: width from the visible iris, centre placed so the visible bottom stays put
  const bb = bbox(iris, w, h)!
  const rx = bb.w / 2
  const ry = Math.max(bb.h / 2, rx * 1.12)
  const cx = bb.x + rx
  const cy = bb.y + bb.h - ry
  // only completed upward (under the lid); below, the drawn iris is kept as is
  const ell = and(ellipseMask(w, h, cx, cy, rx, ry), rectMask(w, h, 0, 0, w - 1, bb.y + bb.h * 0.45))
  const ext = or(iris, ell)
  const irisImg = cloneImg(C)
  const known = erode(iris, w, h, 1)
  if (count(known) > 10) pushPull(irisImg, known, sub(ext, known))
  for (let i = 0; i < n; i++) if (ext[i]) irisImg.data[i * 4 + 3] = 255
  // the mask is soft: the iris fades into the lash line instead of a pixel staircase
  return { socket, white: smoothAlpha(white, w, h, 0.9, 1.8), iris: ext, irisImg }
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
export function buildExpressionLayer(
  original: Img,
  labels: Uint8Array,
  rig: RigConfig,
  variant: Img,
  name: string,
  id: string,
  zones?: { eyes: Rect[]; mouth?: Rect }
): BuiltLayer[] {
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
  if (count(reg) < 30) return []
  reg = and(sub(dilate(fillHoles(reg, w, h), w, h, 2), dilate(hair, w, h, 1)), fg)
  const rm = (r: Rect) => rectMask(w, h, r.x, r.y, r.x + r.w, r.y + r.h)
  const parts = zones && zones.eyes.length === 2 ? splitExpression(reg, zones.eyes.map(rm), zones.mouth ? rm(zones.mouth) : null, w, h, lowerH) : [{ mask: reg } as ReturnType<typeof splitExpression>[number]]
  const out: BuiltLayer[] = []
  parts.forEach((part, k) => {
    const cut = cutout(V, feather(part.mask, w, h, 2))
    if (!cut) return
    out.push({
      meta: {
        id: `${id}-${k}`,
        name: part.name ? `表情：${name}（${part.name}）` : `表情：${name}`,
        role: 'expression',
        expression: name,
        ...(part.part ? { exprPart: part.part } : {}),
        ...(part.side ? { side: part.side } : {}),
        group: 'head',
        rect: cut.rect,
        depth: 0.27,
        visible: true,
        opacity: 1
      },
      img: cut.img
    })
  })
  return out
}
