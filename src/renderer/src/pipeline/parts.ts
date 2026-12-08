// Builds a model from parts the image model drew one by one (the approach of Keshin2D Unlimited's partsgen):
// a hairless version of the character, the front hair alone, the back hair alone and the body from the neck down,
// each on a flat chroma backdrop. Nothing is cut out of the illustration, so hair edges are the drawn edges
// (no saw-tooth where bangs were separated from the forehead) and everything hidden is drawn, not smeared.
import type { MbLayer } from '../engine/types'
import { buildModel, classify, L, majority, type BuildInput, type BuildResult, type BuiltLayer } from './build'
import {
  applyCurves,
  despillAll,
  keyShare,
  bbox,
  sub,
  and,
  colourCurves,
  close,
  count,
  cutout,
  dilate,
  pushPull,
  cloneImg,
  fillHoles,
  distanceFrom,
  erode,
  gaussField,
  or,
  smoothAlpha,
  findShiftEdges,
  flatten,
  keyOut,
  makeImg,
  matte,
  components,
  resizeImg,
  shiftImg,
  type ColourFix,
  type Img,
  type KeyColour,
  type Mask
} from './imageops'

export interface PartsInput extends Omit<BuildInput, 'original'> {
  /** The prepared illustration (only used to register the parts). */
  original: Img
  key: KeyColour
  /** Character without any hair, on the key backdrop. Face pieces, part map and variants all come from this. */
  nohair: Img
  hairFront?: Img
  hairBack?: Img
  /** Neck (extended up behind the chin) and everything below, on the key backdrop. */
  body?: Img
  /** The body without its arms (the torso behind them drawn in): the arms become their own layers. */
  bodyNoArms?: Img
  /** One complete drawing per layer: the bangs, each side lock, the upper and the lower body, each arm. */
  hairBangs?: Img
  hairSideL?: Img
  hairSideR?: Img
  upperBody?: Img
  lowerBody?: Img
  /** The neck alone (the upper body is often drawn without it). */
  neck?: Img
  /** Wings and tail alone (empty when the character has none). */
  wingsTail?: Img
  armL?: Img
  armR?: Img
  /** Part map of the illustration itself: drawn hair is kept inside the hair it shows (image models invent strands). */
  partmapOrig?: Img
  /** Things worn in the hair or on the head (ribbons, clips, hats, animal ears), drawn alone. */
  accessories?: Img
  /** A second front hair, asked as an edit of the illustration (keep the front hair, paint the rest): the better fit wins. */
  hairFrontAlt?: Img
}

type Progress = (stage: string, p: number) => void

const WHITE: [number, number, number] = [255, 255, 255]

interface Fit {
  s: number
  tx: number
  ty: number
  /** share of the part lying where it may be, after the fit (1 = all of it) */
  prec?: number
}

/**
 * Finds the scale + offset that lays a drawn part's mask P onto where it belongs. An image model asked for a part
 * "alone" may reframe it (hair alone comes back zoomed in to fill the canvas). Scored at 1/4 size with an
 * F1 score: P should lie inside `allow` and cover `cover`.
 * Nelder-Mead from a few starting scales; returns identity unless a fit is clearly better.
 */
function fitSimilarity(P: Mask, allow: Mask, cover: Mask, w: number, h: number, dbg?: string[]): Fit {
  const f = 4
  const sw = Math.floor(w / f)
  const sh = Math.floor(h / f)
  const down = (m: Mask) => {
    const o = new Float32Array(sw * sh)
    for (let y = 0; y < sh * f; y++) for (let x = 0; x < sw * f; x++) if (m[y * w + x]) o[((y / f) | 0) * sw + ((x / f) | 0)] += 1 / (f * f)
    return o
  }
  const A = gaussField(down(allow), sw, sh, 1.5)
  const C = gaussField(down(cover), sw, sh, 1)
  let coverN = 0
  for (let i = 0; i < C.length; i++) coverN += C[i]
  const pd = down(P)
  const pts: number[] = []
  let pN = 0
  for (let i = 0; i < pd.length; i++) if (pd[i] > 0.5) pN++
  const step = Math.max(1, Math.floor(pN / 6000))
  let k = 0
  for (let i = 0; i < pd.length; i++) if (pd[i] > 0.5 && k++ % step === 0) pts.push(i % sw, (i / sw) | 0)
  if (!pts.length || coverN < 10) return { s: 1, tx: 0, ty: 0, prec: 1 }
  const sample = (F: Float32Array, x: number, y: number) => {
    const xi = Math.round(x)
    const yi = Math.round(y)
    return xi < 0 || yi < 0 || xi >= sw || yi >= sh ? 0 : F[yi * sw + xi]
  }
  const score = ([sc, tx, ty]: number[], precOnly = false) => {
    // (image models zoom a part drawn alone to fill the canvas: on a small figure that is 3x or more)
    if (sc < 0.22 || sc > 1.6) return -1
    let pa = 0
    let pc = 0
    const m = pts.length / 2
    for (let i = 0; i < pts.length; i += 2) {
      const x = pts[i] * sc + tx
      const y = pts[i + 1] * sc + ty
      pa += Math.min(1, sample(A, x, y) * 1.5)
      pc += Math.min(1, sample(C, x, y) * 1.5)
    }
    const prec = pa / m
    if (precOnly) return prec
    const rec = Math.min(1, ((pc / m) * pN * sc * sc) / coverN)
    // F1: a part with invented length must not be shrunk until it fits (that loses the crown)
    return prec + rec > 0 ? (2 * prec * rec) / (prec + rec) : 0
  }
  // starting points: same frame, and the part's bbox top/centre pinned to the cover's at a few scales
  const bb = (F: Float32Array | Mask, W: number, H: number) => {
    let x0 = W
    let y0 = H
    let x1 = -1
    let y1 = -1
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++)
        if (F[y * W + x] > 0.5) {
          if (x < x0) x0 = x
          if (x > x1) x1 = x
          if (y < y0) y0 = y
          if (y > y1) y1 = y
        }
    return { x0, y0, x1, y1 }
  }
  const pb = bb(pd, sw, sh)
  const cb = bb(C, sw, sh)
  const starts: number[][] = [[1, 0, 0]]
  for (const sc of [0.25, 0.32, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.1, 1.25]) {
    const pcx = (pb.x0 + pb.x1) / 2
    const ccx = (cb.x0 + cb.x1) / 2
    starts.push([sc, ccx - pcx * sc, cb.y0 - pb.y0 * sc])
  }
  const nm = (x0: number[]) => {
    const d = [0.04, 3, 3]
    let simplex = [x0, ...d.map((v, i) => x0.map((u, j) => (j === i ? u + v : u)))]
    let vals = simplex.map((v) => score(v))
    for (let it = 0; it < 120; it++) {
      const order = vals.map((v, i) => [v, i]).sort((a, b) => b[0] - a[0])
      simplex = order.map((o) => simplex[o[1]])
      vals = order.map((o) => o[0])
      const c = [0, 1, 2].map((j) => (simplex[0][j] + simplex[1][j] + simplex[2][j]) / 3)
      const worst = simplex[3]
      const refl = c.map((v, j) => v + (v - worst[j]))
      const fr = score(refl)
      if (fr > vals[0]) {
        const exp = c.map((v, j) => v + 2 * (v - worst[j]))
        const fe = score(exp)
        ;[simplex[3], vals[3]] = fe > fr ? [exp, fe] : [refl, fr]
      } else if (fr > vals[2]) [simplex[3], vals[3]] = [refl, fr]
      else {
        const con = c.map((v, j) => v + 0.5 * (worst[j] - v))
        const fc = score(con)
        if (fc > vals[3]) [simplex[3], vals[3]] = [con, fc]
        else for (let i = 1; i < 4; i++) (simplex[i] = simplex[i].map((v, j) => simplex[0][j] + 0.5 * (v - simplex[0][j]))), (vals[i] = score(simplex[i]))
      }
    }
    const b = vals.indexOf(Math.max(...vals))
    return { x: simplex[b], v: vals[b] }
  }
  const base = score([1, 0, 0])
  // most of the part already lies where it belongs: it is drawn in place (extra invented strands are clipped
  // later); refitting such a part would shrink it to squeeze the invented length in
  const basePrec = score([1, 0, 0], true)
  // (unless it covers too little of where it belongs: a part drawn zoomed in still lies "inside" a big hair area)
  if (basePrec > 0.72 && base > 0.7) return { s: 1, tx: 0, ty: 0, prec: basePrec }
  let best = { x: [1, 0, 0], v: base }
  for (const st of starts) {
    const r = nm(st)
    if (r.v > best.v) best = r
  }
  // small moves are left to the edge-based shift; only a real reframing is applied here
  if (best.v < base + 0.05 || Math.abs(best.x[0] - 1) < 0.03) return { s: 1, tx: 0, ty: 0, prec: basePrec }
  return { s: best.x[0], tx: best.x[1] * f, ty: best.x[2] * f, prec: score(best.x, true) }
}

/** Resamples img so that its pixel (x, y) lands at (s*x + tx, s*y + ty); bilinear on premultiplied colour. */
function warpSimilarity(img: Img, { s, tx, ty }: Fit): Img {
  const { w, h } = img
  const out = makeImg(w, h)
  const d = img.data
  const o = out.data
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const sx = (x - tx) / s
      const sy = (y - ty) / s
      const x0 = Math.floor(sx)
      const y0 = Math.floor(sy)
      const fx = sx - x0
      const fy = sy - y0
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (const [xx, yy, wt] of [
        [x0, y0, (1 - fx) * (1 - fy)],
        [x0 + 1, y0, fx * (1 - fy)],
        [x0, y0 + 1, (1 - fx) * fy],
        [x0 + 1, y0 + 1, fx * fy]
      ]) {
        if (xx < 0 || yy < 0 || xx >= w || yy >= h || !wt) continue
        const j = (yy * w + xx) * 4
        const al = (d[j + 3] / 255) * wt
        r += d[j] * al
        g += d[j + 1] * al
        b += d[j + 2] * al
        a += al
      }
      const j = (y * w + x) * 4
      if (a > 0) {
        o[j] = r / a
        o[j + 1] = g / a
        o[j + 2] = b / a
        o[j + 3] = a * 255
      }
    }
  return out
}

/**
 * Key the part out and register it to the illustration: scale/offset against where it belongs (when known),
 * then a fine edge-based shift (image models move the drawing a few px).
 */
/** Drops faint ghost outlines (thin lines with no solid core) image models leave of what they were told to paint over. */
function dropGhosts(img: Img) {
  const { w, h } = img
  const n = w * h
  const core = erode(alphaMask(img, 200), w, h, 2)
  const m0 = alphaMask(img, 24)
  const c0 = components(m0, w, h)
  const coreN = new Float64Array(c0.comps.length + 2)
  for (let i = 0; i < n; i++) if (core[i] && c0.labels[i]) coreN[c0.labels[i]]++
  const keep = new Set(c0.comps.filter((c) => coreN[c.label] >= Math.max(30, c.area * 0.2)).map((c) => c.label))
  // faint (half-keyed) washes over the painted area go too
  for (let i = 0; i < n; i++) if (m0[i] && (!keep.has(c0.labels[i]) || img.data[i * 4 + 3] < 90)) img.data[i * 4 + 3] = 0
}

function registerPart(
  original: Img,
  part: Img,
  key: KeyColour,
  ref: Img,
  where?: { allow: Mask; cover: Mask },
  notes?: string[],
  name = '',
  ghosts = false
): Img {
  let keyed = keyOut(resizeImg(part, original.w, original.h), key)
  if (ghosts) dropGhosts(keyed)
  if (where) {
    // a drawing that already sits on the illustration (same colours where the part shows) is only checked, never
    // refitted: one that carries extra things (the whole outfit drawn with the hair) would otherwise be shrunk
    // until it "fits", and come out in the wrong place
    let inPlace = false
    {
      let k = 0
      let a = 0
      const n = original.w * original.h
      for (let i = 0; i < n; i += 3) {
        if (!where.cover[i]) continue
        a++
        const j = i * 4
        if (keyed.data[j + 3] < 128) continue
        const d = Math.abs(keyed.data[j] - original.data[j]) + Math.abs(keyed.data[j + 1] - original.data[j + 1]) + Math.abs(keyed.data[j + 2] - original.data[j + 2])
        if (d < 70) k++
      }
      inPlace = a > 100 && k / a > 0.7
    }
    const fit = inPlace ? { ...fitSimilarity(alphaMask(keyed), where.allow, where.cover, original.w, original.h, notes), s: 1, tx: 0, ty: 0 } : fitSimilarity(alphaMask(keyed), where.allow, where.cover, original.w, original.h, notes)
    if (inPlace) notes?.push(`inplace:${name}`)
    if (fit.s !== 1) {
      keyed = warpSimilarity(keyed, fit)
      notes?.push(`refit:${name}:${fit.s.toFixed(2)}`)
    }
    // share of the part lying where it belongs; low = the model drew a different part (invented hair): redraw
    notes?.push(`q:${name}:${(fit.prec ?? 1).toFixed(2)}`)
  }
  const { dx, dy } = findShiftEdges(ref, flatten(keyed, WHITE), 10)
  return dx || dy ? shiftImg(keyed, dx, dy) : keyed
}

/**
 * One physics chain per hair strand: strand tips are the peaks of the hair's bottom outline (each lock hangs
 * lower than the gaps beside it). Each chain reaches only across its own strand, so locks swing on their own over a
 * still base, like the "base + swinging locks" layering of hand-made rigs — without cutting the drawing apart.
 */
function strandChains(m: Mask, w: number, h: number, rootAt: (x: number, top: number) => number, prom: number, maxN = 14) {
  const bottom = new Float32Array(w).fill(-1)
  const top = new Float32Array(w).fill(-1)
  for (let x = 0; x < w; x++) {
    let run = 0
    for (let y = h - 1; y >= 0; y--) {
      if (m[y * w + x]) {
        if (++run >= 3) {
          bottom[x] = y + 2
          break
        }
      } else run = 0
    }
    for (let y = 0; y < h; y++)
      if (m[y * w + x]) {
        top[x] = y
        break
      }
  }
  // smooth inside runs of valid columns
  const b = new Float32Array(w).fill(-1)
  for (let x = 0; x < w; x++) {
    if (bottom[x] < 0) continue
    let sum = 0
    let k = 0
    for (let d = -3; d <= 3; d++) if (x + d >= 0 && x + d < w && bottom[x + d] >= 0) (sum += bottom[x + d]), k++
    b[x] = sum / k
  }
  // candidate peaks (centre of plateaus), with valleys between neighbours; drop the least prominent until all pass
  let peaks: number[] = []
  for (let x = 1; x < w - 1; x++) {
    if (b[x] < 0) continue
    let l = x - 1
    while (l >= 0 && b[l] === b[x]) l--
    let r = x + 1
    while (r < w && b[r] === b[x]) r++
    if ((l < 0 || b[l] < b[x]) && (r >= w || b[r] < b[x])) {
      peaks.push(Math.round((l + r) / 2))
      x = r - 1
    }
  }
  const valley = (a: number, c: number) => {
    // lowest bottom (smallest y) between two peaks; a column without hair is a hard valley
    let vx = a
    let vy = Infinity
    for (let x = a; x <= c; x++) {
      const y = b[x] < 0 ? -Infinity : b[x]
      if (y < vy) (vy = y), (vx = x)
    }
    return { x: vx, y: vy }
  }
  for (;;) {
    let worst = -1
    let wp = Infinity
    for (let i = 0; i < peaks.length; i++) {
      const lv = i > 0 ? valley(peaks[i - 1], peaks[i]).y : -Infinity
      const rv = i < peaks.length - 1 ? valley(peaks[i], peaks[i + 1]).y : -Infinity
      const pr = b[peaks[i]] - Math.max(lv, rv)
      if (pr < wp) (wp = pr), (worst = i)
    }
    if (worst < 0 || (wp >= prom && peaks.length <= maxN)) break
    peaks.splice(worst, 1)
  }
  const chains: { root: { x: number; y: number }; length: number; anchorX: number; width: number; k: number; lx: number; rx: number; tipY: number }[] = []
  peaks.forEach((px, i) => {
    let x0 = px
    while (x0 > 0 && b[x0 - 1] >= 0) x0--
    let x1 = px
    while (x1 < w - 1 && b[x1 + 1] >= 0) x1++
    const lx = i > 0 ? Math.max(x0, valley(peaks[i - 1], px).x) : x0
    const rx = i < peaks.length - 1 ? Math.min(x1, valley(px, peaks[i + 1]).x) : x1
    const rootY = Math.max(top[px] + 6, rootAt(px, top[px]))
    const len = b[px] - rootY
    if (len < prom * 2) return
    // deterministic stiffness spread 0.8..1.2 so neighbours drift out of phase
    const k = 0.9 + 0.2 * (((px * 2654435761) >>> 0) % 1000) / 1000
    chains.push({ root: { x: px, y: rootY }, length: len, anchorX: px, width: Math.max(8, (rx - lx) * 0.45), k, lx, rx, tipY: b[px] })
  })
  return chains
}

type Lock = ReturnType<typeof strandChains>[number]

function lineStats(img: Img, m: Mask) {
  let sum = 0
  let cnt = 0
  for (let i = 0; i < m.length; i++)
    if (m[i]) {
      const j = i * 4
      sum += img.data[j] * 0.3 + img.data[j + 1] * 0.59 + img.data[j + 2] * 0.11
      cnt++
    }
  const mean = cnt ? sum / cnt : 128
  let nl = 0
  for (let i = 0; i < m.length; i++) {
    const j = i * 4
    if (m[i] && img.data[j] * 0.3 + img.data[j + 1] * 0.59 + img.data[j + 2] * 0.11 < mean * 0.5) nl++
  }
  return { mean, cnt, nl }
}


/**
 * Cuts a drawn hair part into one image per lock, in two stages, both geodesic floods in which crossing a drawn line
 * between strands sideways is expensive (so cuts run along the artist's lines where there are lines):
 *  1. zones — the bangs over the face and the locks beside it on each side grow from their own areas;
 *  2. locks — inside each zone, every lock grows up from its tip (climbing is cheap, going down past a tip dear).
 * The pixels of a separating line go to both neighbours, so at rest the stack is exactly the drawing. Also returns a
 * still "base" (the upper, opaque part of the hair) that sits under the locks: when two locks swing apart, hair shows
 * in the gap, not a hole — the inner hair Live2D models keep under their swinging parts.
 */
/**
 * Hair hidden under other hair becomes a soft, slightly shaded underlayer (in place): a wide blur of the hair's own
 * colours without its strand lines and outlines. When the hair above moves, this shows instead of a second set of
 * strands — and, unlike a nearest-colour fill, without streaks or hard edges.
 */
function flattenLines(img: Img, region: Mask, w: number, h: number, r = 8, shade = 0.94) {
  const n = w * h
  const lum = (i: number) => img.data[i * 4] * 0.3 + img.data[i * 4 + 1] * 0.59 + img.data[i * 4 + 2] * 0.11
  let sum = 0
  let cnt = 0
  for (let i = 0; i < n; i++) if (img.data[i * 4 + 3] > 200) (sum += lum(i)), cnt++
  if (cnt < 50) return
  const dark = new Uint8Array(n)
  for (let i = 0; i < n; i++) dark[i] = img.data[i * 4 + 3] > 0 && lum(i) < (sum / cnt) * 0.72 ? 1 : 0
  const darkD = dilate(dark, w, h, 1)
  // summed-area tables of colour and weight over the line-free opaque hair
  const W1 = w + 1
  const S = [new Float64Array(W1 * (h + 1)), new Float64Array(W1 * (h + 1)), new Float64Array(W1 * (h + 1)), new Float64Array(W1 * (h + 1))]
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      const k = img.data[i * 4 + 3] > 200 && !darkD[i] ? 1 : 0
      const o = (y + 1) * W1 + x + 1
      for (let c = 0; c < 4; c++) {
        const v = c < 3 ? img.data[i * 4 + c] * k : k
        S[c][o] = v + S[c][o - 1] + S[c][o - W1] - S[c][o - W1 - 1]
      }
    }
  const box = (c: number, x0: number, y0: number, x1: number, y1: number) => S[c][y1 * W1 + x1] - S[c][y0 * W1 + x1] - S[c][y1 * W1 + x0] + S[c][y0 * W1 + x0]
  for (let i = 0; i < n; i++) {
    if (!region[i]) continue
    const x = i % w
    const y = (i / w) | 0
    for (let rr = r; rr <= r * 4; rr *= 2) {
      const x0 = Math.max(0, x - rr)
      const y0 = Math.max(0, y - rr)
      const x1 = Math.min(w, x + rr + 1)
      const y1 = Math.min(h, y + rr + 1)
      const k = box(3, x0, y0, x1, y1)
      if (k < 4) continue
      for (let c = 0; c < 3; c++) img.data[i * 4 + c] = (box(c, x0, y0, x1, y1) / k) * shade
      break
    }
  }
}

/** Drops whole pieces of a drawing that lie mostly outside `allow` (never cuts through a piece). */
function dropOutside(img: Img, allow: Mask, minInside = 0.3, openR = 0) {
  const m0 = alphaMask(img, 24)
  // with openR, pieces joined to the part by a thin neck count on their own (a stray little copy of the head drawn
  // on top of the hair); the neck itself goes with them when it lies outside
  const m = openR ? and(dilate(erode(m0, img.w, img.h, openR), img.w, img.h, openR + 1), m0) : m0
  const cc = components(m, img.w, img.h)
  const inside = new Float64Array(cc.comps.length + 2)
  for (let i = 0; i < m.length; i++) if (m[i] && allow[i]) inside[cc.labels[i]]++
  const drop = new Set(cc.comps.filter((c) => inside[c.label] < c.area * minInside).map((c) => c.label))
  let k = 0
  for (let i = 0; i < m.length; i++) {
    if (!m0[i]) continue
    if ((m[i] && drop.has(cc.labels[i])) || (!m[i] && !allow[i])) (img.data[i * 4 + 3] = 0), k++
  }
  return k
}

/** Removes stray thin lines left from a faint copy of the whole picture (image models leave such ghost outlines
 *  around an isolated piece): only what lies near a solid part of the piece stays. */
function dropStrayLines(img: Img, r = 2) {
  const m = alphaMask(img, 128)
  const core = dilate(erode(m, img.w, img.h, r), img.w, img.h, r + 3)
  let k = 0
  for (let i = 0; i < m.length; i++) if (img.data[i * 4 + 3] && !core[i]) (img.data[i * 4 + 3] = 0), k++
  return k
}

/** Alpha-over of several layers into one image of the same size. */
function overAll(w: number, h: number, imgs: Img[]): Img {
  const o = makeImg(w, h)
  for (const s of imgs)
    for (let i = 0; i < w * h; i++) {
      const j = i * 4
      const a = s.data[j + 3] / 255
      if (!a) continue
      const da = o.data[j + 3] / 255
      const oa = a + da * (1 - a)
      for (let c = 0; c < 3; c++) o.data[j + c] = (s.data[j + c] * a + o.data[j + c] * da * (1 - a)) / oa
      o.data[j + 3] = oa * 255
    }
  return o
}

function splitLocks(
  img: Img,
  locks0: Lock[],
  w: number,
  h: number,
  zones?: { seed: (x: number, y: number) => number; sideBaseY?: number }
): { parts: { img: Img; lock: Lock; zone: number }[]; base: Img } {
  const n = w * h
  let locks = locks0
  const m = alphaMask(img, 24)
  const st = lineStats(img, m)
  const useLines = st.mean > 70 && st.nl < st.cnt * 0.3
  const lum = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const j = i * 4
    lum[i] = img.data[j] * 0.3 + img.data[j + 1] * 0.59 + img.data[j + 2] * 0.11
  }
  const isLine = (i: number) => useLines && lum[i] < st.mean * 0.55
  // Dial's algorithm: integer step costs, a ring of buckets
  const flood = (owner: Int16Array, allow: (i: number) => boolean, climb: boolean) => {
    const dist = new Int32Array(n).fill(0x7fffffff)
    const RING = 512
    const buckets: number[][] = Array.from({ length: RING }, () => [])
    let pending = 0
    const push = (d: number, i: number, l: number) => {
      if (d >= dist[i]) return
      dist[i] = d
      owner[i] = l
      buckets[d % RING].push(i)
      pending++
    }
    for (let i = 0; i < n; i++) if (owner[i] >= 0) push(0, i, owner[i])
    for (let d = 0; pending > 0; d++) {
      const bk = buckets[d % RING]
      while (bk.length) {
        const i = bk.pop()!
        pending--
        if (dist[i] !== d) continue
        const l = owner[i]
        const x = i % w
        const j = i * 4
        for (let e = 0; e < 4; e++) {
          const q = e === 0 ? (x > 0 ? i - 1 : -1) : e === 1 ? (x < w - 1 ? i + 1 : -1) : e === 2 ? (i >= w ? i - w : -1) : i + w < n ? i + w : -1
          if (q < 0 || !m[q] || !allow(q)) continue
          const k = q * 4
          const dc = Math.abs(img.data[j] - img.data[k]) + Math.abs(img.data[j + 1] - img.data[k + 1]) + Math.abs(img.data[j + 2] - img.data[k + 2])
          // lines between strands run lengthwise: crossing one sideways is dear, stepping over a crosswise line is not
          const base = climb ? (e < 2 ? 18 : e === 2 ? 5 : 30) : e < 2 ? 18 : 6
          push(d + base + (isLine(q) ? (e < 2 ? 300 : 40) : 0) + Math.min(150, Math.round(dc * 0.2)), q, l)
        }
      }
    }
  }
  // stage 1: zones
  const zone = new Int16Array(n).fill(-1)
  if (zones) {
    for (let i = 0; i < n; i++) if (m[i] && !isLine(i)) zone[i] = zones.seed(i % w, (i / w) | 0)
    flood(zone, () => true, false)
  } else for (let i = 0; i < n; i++) if (m[i]) zone[i] = 0
  // a lock belongs to the zone its tip hangs in
  const tipArea = (c: Lock, f: (i: number) => void) => {
    const len = Math.max(20, c.tipY - c.root.y)
    const half = Math.max(2, (c.rx - c.lx) * 0.3)
    for (let y = Math.round(c.tipY - len * 0.2); y <= Math.round(c.tipY); y++)
      for (let x = Math.round(c.anchorX - half); x <= Math.round(c.anchorX + half); x++) {
        if (x < 0 || y < 0 || x >= w || y >= h) continue
        const i = y * w + x
        if (m[i] && !isLine(i)) f(i)
      }
  }
  let lockZone = locks.map((c) => {
    const votes = new Map<number, number>()
    tipArea(c, (i) => zone[i] >= 0 && votes.set(zone[i], (votes.get(zone[i]) ?? 0) + 1))
    return [...votes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0
  })
  // without lines between strands a lock can only be cut straight, and a straight cut opens when the pieces swing:
  // then each zone is one lock (the longest one's axis)
  if (!useLines) {
    const keep: Lock[] = []
    const kz: number[] = []
    for (const z of new Set(lockZone)) {
      const mine = locks.filter((_, i) => lockZone[i] === z)
      const longest = mine.reduce((a, c) => (c.tipY - c.root.y > a.tipY - a.root.y ? c : a))
      keep.push({ ...longest, lx: Math.min(...mine.map((c) => c.lx)), rx: Math.max(...mine.map((c) => c.rx)) })
      kz.push(z)
    }
    locks = keep
    lockZone = kz
  }
  // stage 2: locks inside each zone, grown from their tips
  const owner = new Int16Array(n).fill(-1)
  locks.forEach((c, li) => {
    const len = Math.max(20, c.tipY - c.root.y)
    const half = Math.max(2, (c.rx - c.lx) * 0.3)
    for (let y = Math.round(c.tipY - len * 0.2); y <= Math.round(c.tipY); y++)
      for (let x = Math.round(c.anchorX - half); x <= Math.round(c.anchorX + half); x++) {
        if (x < 0 || y < 0 || x >= w || y >= h) continue
        const i = y * w + x
        if (m[i] && !isLine(i) && zone[i] === lockZone[li]) owner[i] = li
      }
  })
  flood(owner, () => true, true)
  // the zone wins: a pixel in a zone belongs to that zone's nearest lock (a zone without locks keeps the flood's)
  for (let i = 0; i < n; i++) {
    const o = owner[i]
    const z = zone[i]
    if (o < 0 || z < 0 || lockZone[o] === z) continue
    const x = i % w
    let best = -1
    let bd = Infinity
    locks.forEach((c, li) => {
      if (lockZone[li] !== z) return
      const d = Math.abs(x - c.anchorX)
      if (d < bd) (bd = d), (best = li)
    })
    if (best >= 0) owner[i] = best
  }
  // the faint rim outside the mask belongs only to the lock right beside it (shared, it would stay behind as a thin
  // ghost outline when that lock swings away)
  for (let pass = 0; pass < 4; pass++) {
    const prev = owner.slice()
    for (let y = 1; y < h - 1; y++)
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x
        if (prev[i] >= 0 || !img.data[i * 4 + 3]) continue
        const o = prev[i - 1] >= 0 ? prev[i - 1] : prev[i + 1] >= 0 ? prev[i + 1] : prev[i - w] >= 0 ? prev[i - w] : prev[i + w]
        if (o >= 0) owner[i] = o
      }
  }
  // slivers (a strand tip or a bit of outline cut off from its lock) would swing on their own and float free of
  // the hair: they join the lock they touch most
  {
    locks = [...locks]
    const area = new Int32Array(locks.length)
    for (let i = 0; i < n; i++) if (owner[i] >= 0) area[owner[i]]++
    const small = (li: number) => area[li] > 0 && area[li] < n * 0.0025
    for (let li = 0; li < locks.length; li++) {
      if (!small(li)) continue
      const touch = new Map<number, number>()
      for (let i = 0; i < n; i++) {
        if (owner[i] !== li) continue
        const x = i % w
        for (const q of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
          if (q < 0 || q >= n) continue
          const o = owner[q]
          if (o >= 0 && o !== li && !small(o)) touch.set(o, (touch.get(o) ?? 0) + 1)
        }
      }
      let to = [...touch.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
      if (to == null) {
        let bd = Infinity
        locks.forEach((c, k) => {
          if (k === li || small(k) || !area[k]) return
          const d = Math.abs(c.anchorX - locks[li].anchorX) + (lockZone[k] === lockZone[li] ? 0 : w)
          if (d < bd) (bd = d), (to = k)
        })
      }
      if (to == null) continue
      for (let i = 0; i < n; i++) if (owner[i] === li) owner[i] = to
      area[to] += area[li]
      area[li] = 0
      locks[to] = { ...locks[to], tipY: Math.max(locks[to].tipY, locks[li].tipY), lx: Math.min(locks[to].lx, locks[li].lx), rx: Math.max(locks[to].rx, locks[li].rx) }
    }
  }
  const imgs = locks.map((_, li) => {
    const mine = new Uint8Array(n)
    for (let i = 0; i < n; i++) if (owner[i] === li) mine[i] = 1
    const near = dilate(mine, w, h, 2)
    const out = makeImg(w, h)
    for (let i = 0; i < n; i++) {
      if (!img.data[i * 4 + 3]) continue
      // the soft silhouette rim (outside the mask) and line pixels along the cut belong to the lock beside them
      const take = mine[i] || (near[i] && m[i] && (!useLines || isLine(i)))
      if (take) out.data.set(img.data.subarray(i * 4, i * 4 + 4), i * 4)
    }
    return out
  })
  // still base: opaque interior of the upper part of each lock, so gaps fill with hair when the locks swing. Only
  // flat hair colour: strand lines and outlines left in it would stay behind as a ghost of the lock. Bangs keep it
  // down to half their length (the forehead must not show through); side locks hang beside the body, where a still
  // copy would show next to the swinging lock, so theirs ends just below the root.
  const inner = erode(alphaMask(img, 250), w, h, 2)
  const base = makeImg(w, h)
  const want = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    if (!inner[i] || owner[i] < 0) continue
    const c = locks[owner[i]]
    const y = (i / w) | 0
    const len = Math.max(20, c.tipY - c.root.y)
    const t = (y - c.root.y) / len
    if (lockZone[owner[i]] === 0 || zones?.sideBaseY == null) want[i] = t < 0.4 ? 1 : t > 0.65 ? 0 : 1 - (t - 0.4) / 0.25
    else want[i] = Math.min(1, Math.max(0, (zones.sideBaseY - y) / 24))
  }
  const region = new Uint8Array(n)
  for (let i = 0; i < n; i++)
    if (want[i] > 0) {
      region[i] = 1
      base.data.set(img.data.subarray(i * 4, i * 4 + 4), i * 4)
    }
  // the colour comes from the whole drawn front hair (context beyond the base region)
  const src = makeImg(w, h)
  src.data.set(img.data)
  flattenLines(src, region, w, h, 6, 0.97)
  const known = region
  for (let i = 0; i < n; i++) if (region[i]) base.data.set(src.data.subarray(i * 4, i * 4 + 3), i * 4)
  for (let i = 0; i < n; i++) if (known[i]) base.data[i * 4 + 3] = Math.round(255 * want[i])
  return { parts: imgs.map((img, i) => ({ img, lock: locks[i], zone: lockZone[i] })), base }
}

function registerPartmap(original: Img, pm: Img): Img {
  const r = resizeImg(pm, original.w, original.h)
  const { dx, dy } = findShiftEdges(original, r, 12)
  return dx || dy ? shiftImg(r, dx, dy) : r
}

function alphaMask(img: Img, thr = 128): Mask {
  const m = new Uint8Array(img.w * img.h)
  for (let i = 0; i < m.length; i++) m[i] = img.data[i * 4 + 3] >= thr ? 1 : 0
  return m
}

function composite(w: number, h: number, layers: BuiltLayer[]): Img {
  const out = makeImg(w, h)
  const o = out.data
  // irises are drawn larger than they show (completed under the lids) and clipped to the eye white
  const white = new Uint8Array(w * h)
  for (const l of layers) {
    if (l.meta.role !== 'eyeMask') continue
    const { x: rx, y: ry } = l.meta.rect
    for (let y = 0; y < l.img.h; y++)
      for (let x = 0; x < l.img.w; x++) if (x + rx < w && y + ry < h) white[(y + ry) * w + x + rx] = Math.max(white[(y + ry) * w + x + rx], l.img.data[(y * l.img.w + x) * 4 + 3])
  }
  for (const l of layers) {
    if (l.meta.role !== 'body' && l.meta.role !== 'legs' && l.meta.role !== 'arm' && l.meta.role !== 'wing' && l.meta.role !== 'tail' && l.meta.role !== 'hairBack' && l.meta.role !== 'hairFront' && l.meta.role !== 'face' && l.meta.role !== 'eye' && l.meta.role !== 'iris' && l.meta.role !== 'mouth' && l.meta.role !== 'hairAcc') continue
    const { x: rx, y: ry } = l.meta.rect
    const s = l.img
    for (let y = 0; y < s.h; y++)
      for (let x = 0; x < s.w; x++) {
        const X = x + rx
        const Y = y + ry
        if (X < 0 || Y < 0 || X >= w || Y >= h) continue
        const si = (y * s.w + x) * 4
        const a = (s.data[si + 3] / 255) * (l.meta.role === 'iris' ? white[Y * w + X] / 255 : 1)
        if (!a) continue
        const di = (Y * w + X) * 4
        const da = o[di + 3] / 255
        const oa = a + da * (1 - a)
        for (let c = 0; c < 3; c++) o[di + c] = (s.data[si + c] * a + (o[di + c] * da * (1 - a))) / oa
        o[di + 3] = oa * 255
      }
  }
  return out
}

export async function buildFromParts(input: PartsInput, progress: Progress = () => {}): Promise<BuildResult> {
  const O = input.original
  const { w, h } = O
  const n = w * h
  const refO = flatten(O, WHITE)
  progress('parts', 0.02)
  const notes: string[] = []
  // where the illustration has hair / anything at all (from its part map), when we have one
  let hairO: Mask | null = null
  let fgO: Mask | null = null
  let accO: Mask | null = null
  if (input.partmapOrig) {
    const lab = majority(classify(registerPartmap(O, input.partmapOrig)), w, h)
    hairO = new Uint8Array(n)
    fgO = new Uint8Array(n)
    for (let i = 0; i < n; i++) {
      if (lab[i] === L.hair || lab[i] === L.headAcc) hairO[i] = 1
      if (lab[i] === L.headAcc) (accO ??= new Uint8Array(n))[i] = 1
      if (lab[i] !== L.none) fgO[i] = 1
    }
    if (count(hairO) < n * 0.003) hairO = null
    if (count(fgO) < n * 0.02) fgO = null
    if (accO && count(accO) < n * 0.0004) accO = null
  }
  const N = registerPart(O, input.nohair, input.key, refO, fgO && hairO ? { allow: dilate(fgO, w, h, 3), cover: fgO } : undefined, notes, 'nohair')
  // the part colours follow the illustration where both show the same pixels (image models add a cast)
  let curvesN: ColourFix | null = null
  if (fgO) {
    const r = new Uint8Array(n)
    for (let i = 0; i < n; i++) r[i] = fgO[i] && !(hairO && hairO[i]) ? 1 : 0
    curvesN = colourCurves(N, O, r)
    if (curvesN) (applyCurves(N, curvesN), notes.push('tone:nohair'))
  }
  const refN = flatten(N, WHITE)
  // variants were drawn from the hairless image: key and register them to it (an overlay never carries backdrop)
  const onN = (v?: Img) => {
    if (!v) return v
    const k = applyCurves(keyOut(resizeImg(v, w, h), input.key), curvesN)
    const { dx, dy } = findShiftEdges(refN, flatten(k, WHITE), 10)
    return dx || dy ? shiftImg(k, dx, dy) : k
  }
  // the hairless character goes through the regular builder: with no hair in the way it yields a clean face,
  // eyes, mouth, expressions and body, plus the rig geometry
  const inner = await buildModel(
    {
      original: N,
      partmap: input.partmap,
      eyesClosed: onN(input.eyesClosed),
      mouthOpen: onN(input.mouthOpen),
      mouthHalf: onN(input.mouthHalf),
      eyesEmpty: onN(input.eyesEmpty),
      expressions: input.expressions?.map((e) => ({ name: e.name, img: onN(e.img)! })),
      analysis: input.analysis
    },
    (s, p) => progress(s, 0.05 + p * 0.75)
  )
  notes.push(...inner.notes.filter((x) => x !== 'no-bangs'), 'parts')
  const rig = inner.rig
  const eyeLine = rig.eyeLine
  const faceCx = rig.faceCenter.x
  const faceW = rig.faceRadius.x * 2
  const lowerH = rig.faceRadius.y / 1.1
  const chinY = eyeLine + lowerH

  const Nm = alphaMask(N, 64)
  // super-deformed (chibi) figures: the whole figure shows (feet inside the frame) and the head is a third or more of
  // its height. Lengths measured in face sizes then mean something else (short arms, waist just below the chin).
  const figTop = (() => {
    const bb = bbox(hairO ? or(hairO, Nm) : Nm, w, h)
    return bb ? bb.y : 0
  })()
  const figBot = (() => {
    const bb = bbox(Nm, w, h)
    return bb ? bb.y + bb.h : h
  })()
  const sd = figBot < h * 0.985 && (chinY - figTop) / Math.max(1, figBot - figTop) > 0.3
  if (sd) {
    notes.push('sd')
    // a bouncier, rounder feel suits a chibi
    rig.bounce.height = Math.max(rig.bounce.height, 1.25)
    rig.bounce.squash = Math.max(rig.bounce.squash, 1.3)
    rig.body.sway = Math.min(rig.body.sway, 0.8)
  }
  const belowChin = new Uint8Array(n)
  for (let i = Math.max(0, Math.round(chinY + lowerH * 0.2)) * w; i < n; i++) belowChin[i] = Nm[i]
  const B = input.body ? registerPart(O, input.body, input.key, refN, { allow: dilate(Nm, w, h, 3), cover: belowChin }, notes, 'body') : null
  // the body without its arms: arms are told apart by colour, so it must sit exactly on the regular body
  let T = B && input.bodyNoArms ? registerPart(O, input.bodyNoArms, input.key, refN, { allow: dilate(Nm, w, h, 3), cover: belowChin }, notes, 'arms') : null
  const hairWhere = (behind: boolean) => (hairO ? { allow: behind ? or(dilate(hairO, w, h, 3), Nm) : dilate(hairO, w, h, 3), cover: hairO } : undefined)
  let back = input.hairBack ? registerPart(O, input.hairBack, input.key, refO, hairWhere(true), notes, 'back') : null
  let front: Img | null = null
  progress('parts', 0.88)
  const clean = hairO ? keyShare(O, hairO, input.key) < 0.05 : false
  const toneHair = (P: Img, name: string, into: string[]) => {
    if (!hairO) return
    if (clean) despillAll(P, input.key, O)
    const cv = colourCurves(P, O, hairO)
    if (cv) (applyCurves(P, cv), into.push(`tone:${name}`))
  }
  if (back) toneHair(back, 'back', notes)
  // ---- one complete drawing per layer: the bangs and each side lock as drawn, never cut out of one another ----
  let locksDrawn: { img: Img; kind: 'bangs' | 'side'; side?: 'L' | 'R' }[] | null = null
  let F: Img | null = null
  const lockOk = { bangs: false, sideL: false, sideR: false }
  if (input.hairBangs) {
    const inHair = hairO ? dilate(hairO, w, h, Math.max(6, Math.round(w * 0.012))) : null
    const reg = (src: Img, name: string) => {
      const img = registerPart(O, src, input.key, refO, undefined, notes, name, true)
      dropStrayLines(img)
      if (inHair) dropOutside(img, inHair, 0.5)
      const m = alphaMask(img, 128)
      const a = count(m)
      // (an empty side lock is fine: the character may have none; empty bangs are a failed drawing)
      if (a < n * 0.0012) return (name === 'bangs' && notes.push('qw:bangs:0'), null)
      if (inHair) {
        let k = 0
        for (let i = 0; i < n; i++) if (m[i] && inHair[i]) k++
        notes.push(`q:${name}:${(k / a).toFixed(2)}`)
        if (k / a < 0.8) return null
      }
      toneHair(img, name, notes)
      return img
    }
    // the whole front hair in one drawing: what the pieces are checked against, and the fallback (still uncut)
    if (input.hairFront) {
      F = registerPart(O, input.hairFront, input.key, refO, hairWhere(false), notes, 'front', true)
      if (inHair) {
        // drawn with much more than the hair (the outfit too) but in place: as a last resort only its hair is kept,
        // rather than losing all of it
        const fm = alphaMask(F, 128)
        let k = 0
        let a = 0
        for (let i = 0; i < n; i++) if (fm[i]) (a++, inHair[i] && k++)
        if (a && k / a < 0.5) {
          const soft = smoothAlpha(inHair, w, h, 1.2, 1.6)
          for (let i = 0; i < n; i++) F.data[i * 4 + 3] = Math.round(F.data[i * 4 + 3] * soft[i])
          notes.push('front-trim-early')
        } else dropOutside(F, inHair, 0.5, Math.max(3, Math.round(w * 0.006)))
      }
      toneHair(F, 'front', notes)
    }
    const bangs = reg(input.hairBangs, 'bangs')
    if (bangs) {
      lockOk.bangs = true
      locksDrawn = [{ img: bangs, kind: 'bangs' }]
      for (const [src, sd] of [
        [input.hairSideL, 'L'],
        [input.hairSideR, 'R']
      ] as const) {
        if (!src) continue
        const im = reg(src, `side${sd}`)
        if (!im) continue
        // a side lock lies on its own side of the face
        const bb = bbox(alphaMask(im, 128), w, h)
        if (!bb || (sd === 'L' ? bb.x + bb.w / 2 > faceCx - faceW * 0.15 : bb.x + bb.w / 2 < faceCx + faceW * 0.15)) continue
        locksDrawn.push({ img: im, kind: 'side', side: sd })
        lockOk[`side${sd}`] = true
      }
      // a side lock the bangs drawing already holds would be there twice
      const bm = alphaMask(bangs, 128)
      locksDrawn = locksDrawn.filter((l) => {
        if (l.kind !== 'side') return true
        const m = alphaMask(l.img, 128)
        let k = 0
        let a = 0
        for (let i = 0; i < n; i++) if (m[i]) (a++, bm[i] && k++)
        return k < a * 0.5
      })
      front = overAll(w, h, [...locksDrawn.filter((l) => l.kind === 'side').map((l) => l.img), bangs])
      // together the pieces must be the front hair (no lock missing)
      if (F) {
        const fm = alphaMask(F, 128)
        const um = alphaMask(front, 64)
        let k = 0
        let a = 0
        for (let i = 0; i < n; i++) if (fm[i]) (a++, um[i] && k++)
        notes.push(`locks-cover:${(a ? k / a : 0).toFixed(2)}`)
        // thin side locks are fine when, with the back hair under them, the illustration's hair has no hole
        let holeOk = false
        if (a && k / a >= 0.6 && hairO && back) {
          const bm2 = alphaMask(back, 128)
          const hz = erode(hairO, w, h, 2)
          let hk = 0
          let ha = 0
          for (let i = 0; i < n; i++) if (hz[i]) (ha++, (um[i] || bm2[i]) && hk++)
          holeOk = ha > 0 && hk / ha >= 0.97
          notes.push(`locks-hair:${ha ? (hk / ha).toFixed(2) : '-'}`)
        }
        if (a && k / a < 0.85 && !holeOk) locksDrawn = null
      }
      if (locksDrawn) notes.push(`locks-drawn:${locksDrawn.length}`)
    }
    // pieces that do not fit together: the front hair stays one whole drawing (one lock), never cut apart
    if (!locksDrawn && F) {
      locksDrawn = [{ img: F, kind: 'bangs' }]
      front = F
      notes.push('locks-whole')
    }
  }
  // new builds: every layer stays a whole drawing (pieces when they fit, else one piece per part); never cut
  const complete = !!input.hairBangs
  {
    // front hair candidates (drawn alone / kept from the illustration): the one that lies where the illustration's
    // hair is, covers the crown and matches its colours wins
    const cands: { img: Img; notes: string[]; tag: string; score: number }[] = []
    for (const [src, tag] of (complete
      ? []
      : [
          [input.hairFront, 'draw'],
          [input.hairFrontAlt, 'keep']
        ]) as [Img | undefined, string][]) {
      if (!src) continue
      const nt: string[] = []
      const img = registerPart(O, src, input.key, refO, hairWhere(false), nt, 'front', true)
      toneHair(img, 'front', nt)
      // the raw drawing's precision counts half: whatever lies outside the illustration's hair is cut off anyway;
      // what decides is how the clipped part looks (crown covered, colours like the illustration)
      let score = 0.5 + 0.5 * Number(nt.find((x) => x.startsWith('q:front:'))?.split(':')[2] ?? 1)
      if (hairO) {
        const fm = alphaMask(img, 128)
        let tot = 0
        let cov = 0
        const top = Math.round(eyeLine - lowerH * 0.6)
        for (let y = 0; y < Math.max(0, top); y++)
          for (let x = 0; x < w; x++) {
            const i = y * w + x
            if (Nm[i] && hairO[i]) (tot++, fm[i] && cov++)
          }
        if (tot > 200) score = Math.min(score, cov / tot - 0.1)
        nt.push(`crown:${tot > 200 ? (cov / tot).toFixed(2) : '-'}`)
        // the front hair is the topmost hair: where it is solid it should look like the illustration there
        const zone = erode(hairO, w, h, 2)
        const accZ = accO ? dilate(accO, w, h, 3) : null
        // compared blurred (redrawn lines never sit exactly on the original ones), as the share of clearly different
        // spots rather than the mean: a recoloured lock is a small part of all the hair
        const solid = new Float32Array(n)
        for (let i = 0; i < n; i++) if (img.data[i * 4 + 3] >= 200 && zone[i] && !(accZ && accZ[i])) solid[i] = 1
        const bl = (f: Float32Array) => gaussField(f, w, h, 4)
        const Wb = bl(solid)
        const ch = (src: Img, c: number) => {
          const f = new Float32Array(n)
          for (let i = 0; i < n; i++) if (solid[i]) f[i] = src.data[i * 4 + c]
          return bl(f)
        }
        const P = [0, 1, 2].map((c) => ch(img, c))
        const Q = [0, 1, 2].map((c) => ch(O, c))
        let bad = 0
        let dn = 0
        for (let i = 0; i < n; i += 2) {
          if (!solid[i] || Wb[i] < 0.5) continue
          const k = 1 / Wb[i]
          const dr = (P[0][i] - Q[0][i]) * k
          const dg = (P[1][i] - Q[1][i]) * k
          const db = (P[2][i] - Q[2][i]) * k
          // a change of hue weighs more than one of brightness (black hair turned dark red is still "dark")
          const d = Math.abs(dr) + Math.abs(dg) + Math.abs(db) + 0.75 * (Math.abs(dr - dg) + Math.abs(dg - db) + Math.abs(db - dr))
          if (d > 70) bad++
          dn++
        }
        if (dn > 200) score = Math.min(score, 1 - (bad / dn) * 2.5)
        nt.push(`colour:${dn > 200 ? (1 - (bad / dn) * 2.5).toFixed(2) : '-'}`)
      }
      cands.push({ img, notes: nt, tag, score })
    }
    if (cands.length) {
      const best = cands.reduce((a, c) => (c.score > a.score ? c : a))
      front = best.img
      notes.push(...best.notes.filter((x) => !x.startsWith('q:front:')), `q:front:${Math.max(0, best.score).toFixed(2)}`)
      if (cands.length > 1)
        notes.push(`pick:front:${best.tag}:${cands.map((c) => `${c.tag}=${c.score.toFixed(2)}(${c.notes.filter((x) => /^(q:front|crown|colour)/.test(x)).join(',')})`).join('/')}`)
    }
  }
  if (B && fgO) {
    const r = new Uint8Array(n)
    for (let i = 0; i < n; i++) r[i] = fgO[i] && !(hairO && hairO[i]) && i / w > chinY ? 1 : 0
    if (keyShare(O, r, input.key) < 0.05) despillAll(B, input.key, O)
    const cv = colourCurves(B, O, r)
    if (cv) (applyCurves(B, cv), notes.push('tone:body'))
  }

  // keep each drawn part where it can be: image models add strands (long hair on a short-haired boy, a lock
  // hanging over the face) and grow the neck into a head-sized column
  const clip = (img: Img, allowed: Mask) => {
    const soft = smoothAlpha(allowed, w, h, 1.2, 1.6)
    const cut = new Uint8Array(n)
    for (let i = 0; i < n; i++) {
      const before = img.data[i * 4 + 3]
      img.data[i * 4 + 3] = Math.round(before * soft[i])
      if (before > 128 && img.data[i * 4 + 3] < 128) cut[i] = 1
    }
    // a cut through the drawing leaves a pale edge with no line; anime silhouettes are outlined, so the new edge
    // gets the part's own line colour (a pale rim reads as a second outline once the layers move apart)
    if (!count(cut)) return
    const lum: number[] = []
    for (let i = 0; i < n; i += 3) if (img.data[i * 4 + 3] > 230) lum.push(img.data[i * 4] * 0.3 + img.data[i * 4 + 1] * 0.59 + img.data[i * 4 + 2] * 0.11)
    lum.sort((p, q) => p - q)
    const thr = lum[Math.floor(lum.length * 0.03)] ?? 60
    let lr = 0
    let lg = 0
    let lb = 0
    let ln = 0
    for (let i = 0; i < n; i++) {
      const j = i * 4
      if (img.data[j + 3] > 230 && img.data[j] * 0.3 + img.data[j + 1] * 0.59 + img.data[j + 2] * 0.11 <= thr) (lr += img.data[j]), (lg += img.data[j + 1]), (lb += img.data[j + 2]), ln++
    }
    if (!ln) return
    const near = dilate(cut, w, h, 2)
    const band = and(near, sub(dilate(cut, w, h, 3), cut))
    for (let i = 0; i < n; i++) {
      const j = i * 4
      if (!band[i] || img.data[j + 3] < 40) continue
      img.data[j] = lr / ln
      img.data[j + 1] = lg / ln
      img.data[j + 2] = lb / ln
    }
  }
  // front hair sticking out past the illustration's silhouette (where it shows only background) was invented by the
  // image model (a little copy of the head on top, a strand in the air): that much goes, with an outline at the cut
  if (complete && fgO) {
    const lim = dilate(fgO, w, h, Math.max(5, Math.round(w * 0.007)))
    const imgs = new Set<Img>()
    if (front) imgs.add(front)
    for (const l of locksDrawn ?? []) imgs.add(l.img)
    for (const im of imgs) clip(im, lim)
  }
  // a whole drawing is used whole when it lies where the illustration has it (share inside >= 0.93); one that does
  // not (invented long hair, hair over the face) is drawn again by the app, and only as a last resort trimmed
  const wholeShare = (img: Img, allow: Mask) => {
    const m = alphaMask(img, 128)
    let k = 0
    let a = 0
    for (let i = 0; i < n; i++) if (m[i]) (a++, allow[i] && k++)
    return a ? k / a : 1
  }
  let frontBad = false
  let backBad = false
  if (hairO && complete) {
    const pad = Math.max(6, Math.round(w * 0.012))
    if (back) {
      const allowB = or(dilate(hairO, w, h, pad), Nm)
      dropOutside(back, allowB, 0.5)
      // behind the character anything goes (it is hidden); what counts is hair showing where the illustration has none
      const bm = alphaMask(back, 128)
      const hid = erode(Nm, w, h, 2)
      const fm = front ? alphaMask(front, 128) : new Uint8Array(n)
      const okZ = dilate(hairO, w, h, pad)
      let extra = 0
      for (let i = 0; i < n; i++) if (bm[i] && !okZ[i] && !hid[i] && !fm[i]) extra++
      let q = 1 - extra / Math.max(1, count(hairO))
      // long hair goes on behind the body: between the hair showing left and right of it, down to where it ends,
      // the back hair must be drawn (hidden at rest, it shows when the body or the locks move)
      {
        const vis = sub(hairO, front ? dilate(alphaMask(front, 128), w, h, 3) : new Uint8Array(n))
        const vb = bbox(vis, w, h)
        if (vb && vb.y + vb.h > chinY + lowerH * 2) {
          let need = 0
          let have = 0
          for (let y = Math.round(chinY + lowerH * 0.5); y < vb.y + vb.h - lowerH * 0.5; y++) {
            let xl = -1
            let xr = -1
            for (let x = 0; x < w; x++) if (vis[y * w + x]) (xl < 0 && (xl = x), (xr = x))
            if (xl < 0) continue
            for (let x = xl; x <= xr; x++) {
              const i = y * w + x
              if (!hid[i]) continue
              need++
              if (bm[i]) have++
            }
          }
          if (need > n * 0.01) {
            const c = have / need
            notes.push(`back-behind:${c.toFixed(2)}`)
            if (c < 0.8) q = Math.min(q, 0.5)
          }
        }
      }
      notes.push(`qw:back:${q.toFixed(2)}`)
      backBad = q < 0.95
    }
    if (front) {
      const q = wholeShare(front, dilate(hairO, w, h, pad))
      notes.push(`qw:front:${q.toFixed(2)}`)
      frontBad = q < 0.93
    }
  }
  if (hairO && (!complete || frontBad || backBad)) {
    if (complete) notes.push(`trimmed:${[frontBad && 'front', backBad && 'back'].filter(Boolean).join(',')}`)
    {
      const hairZone = dilate(close(hairO, w, h, 3), w, h, Math.max(4, Math.round(w * 0.006)))
      if (front && (!complete || frontBad)) {
        clip(front, hairZone)
        if (locksDrawn) for (const l of locksDrawn) clip(l.img, hairZone)
      }
      // a whole drawing that is too big loses only what shows past the illustration's hair: behind the head, the body
      // and the front hair it stays complete (no holes, nothing cut off behind the body)
      if (back && complete && backBad) {
        const keep = or(or(dilate(hairO, w, h, Math.max(6, Math.round(w * 0.012))), erode(Nm, w, h, 2)), front ? dilate(alphaMask(front, 128), w, h, 2) : new Uint8Array(n))
        clip(back, keep)
        dropOutside(back, keep, 0.5)
      }
      // back hair may also sit behind the character (that is where it is drawn in), never out in the open
      if (back && !complete) {
        // the back hair is drawn a little wider than the illustration's hair; where it is the outermost hair its
        // outline must be the illustration's, or a second contour shows around the character
        const z = dilate(hairO, w, h, 2)
        // behind the body it may continue (that is where it is drawn in), but stopping short of the body's outline:
        // the body sways against the hair, and hair cut flush with the outline peeks out as a thin second edge
        const inBody = erode(Nm, w, h, 2)
        for (let i = 0; i < n; i++) if (inBody[i]) z[i] = 1
        // over the crown the front hair is the silhouette: back hair stays inside it (else its own, slightly larger
        // outline rings the head like a double exposure)
        if (front) {
          // inset by how far the front hair moves against the back hair on a full head turn (parallax), so the
          // crown of the back hair never peeks out above the bangs
          const margin = Math.max(3, Math.round(rig.faceRadius.x * 0.15))
          const fm = alphaMask(front, 128)
          // down to the cheeks the front hair is the outline everywhere near it: back hair sticking out past it there
          // shows as a loose tab beside the head once the head turns. Hair standing well clear of the front hair (a
          // twin tail) keeps its own outline.
          // Below the eyes the allowance past the front hair grows smoothly, so the outline has no step.
          // Over the crown: a margin inside the front hair's outline (signed distance). From the temples down: only
          // the outer side is limited, per row, to the front hair's outermost pixel plus an allowance that grows
          // smoothly past the chin; gaps between face and side locks keep their back hair.
          const yCrown = Math.round(eyeLine - lowerH * 0.3)
          const yEnd = Math.round(eyeLine + lowerH * 2.0)
          // the front hair's silhouette with the gaps between its strands closed: back hair stays under those gaps
          const fs = fillHoles(close(fm, w, h, Math.max(3, Math.round(margin * 0.6))), w, h)
          const dOut = distanceFrom(fs, w, h)
          const notF = new Uint8Array(n)
          for (let i = 0; i < n; i++) notF[i] = fs[i] ? 0 : 1
          const dIn = distanceFrom(notF, w, h)
          const near = dilate(fm, w, h, margin * 4)
          const clearD = margin * 2
          // (only with side locks long enough to swing: short hair moves with the head, and back hair kept under it
          // would peek out beside the jaw on a turn)
          const fbb = bbox(fm, w, h)
          const longSide = !!fbb && fbb.y + fbb.h > chinY + lowerH * 0.8
          const hidden = longSide ? erode(alphaMask(front, 200), w, h, 1) : new Uint8Array(n)
          for (let y = 0; y < yEnd; y++) {
            if (y < yCrown) {
              for (let x = 0; x < w; x++) {
                const i = y * w + x
                if (!near[i] || (Nm[i] && !hairO[i])) continue
                if ((fs[i] ? -dIn[i] : dOut[i]) > -margin) z[i] = 0
              }
              continue
            }
            let xl = -1
            let xr = -1
            for (let x = Math.max(0, Math.round(faceCx - faceW * 1.6)); x < Math.min(w, Math.round(faceCx + faceW * 1.6)); x++)
              if (fs[y * w + x]) {
                if (xl < 0) xl = x
                xr = x
              }
            if (xl < 0) continue
            // continuous with the crown rule: a margin inside at the temples, flush around the chin, then outward
            // well inside the front hair down to the chin (front and back hair move a little apart on a turn, and
            // the back hair's edge must never peek out as a second outline), then outward
            const t = Math.min(1, Math.max(0, (y - chinY) / (yEnd - chinY)))
            const allow = -margin * 1.5 + margin * 8.5 * t * t * (3 - 2 * t)
            // only next to the front hair: hair standing well clear of it (a twin tail) keeps its own outline, else
            // the row where this rule ends cuts straight across it
            // back hair fully hidden under the front hair stays (it becomes plain under-hair later): cut away, the
            // backdrop would show in a strip beside the face whenever a side lock swings in
            for (let x = 0; x < w; x++) {
              const i = y * w + x
              if ((x < xl - allow || x > xr + allow) && dOut[i] < clearD && !hidden[i]) z[i] = 0
            }
          }
        }
        clip(back, z)
        // crumbs the clipping left floating outside the hair
        const bm = alphaMask(back, 64)
        const bc = components(bm, w, h)
        const small = new Set(bc.comps.filter((c) => c.area < n * 0.002).map((c) => c.label))
        if (small.size) for (let i = 0; i < n; i++) if (small.has(bc.labels[i])) back.data[i * 4 + 3] = 0
      }
      notes.push('hair-clipped')
    }
  }
  if (B) {
    // body: inside the hairless silhouette; above the chin only a neck-wide column up to the eyes
    const bm = alphaMask(B)
    const row = Math.min(h - 1, Math.round(chinY + lowerH * 0.2))
    let nl = -1
    let nr = -1
    for (let x = Math.round(faceCx - faceW * 0.4); x <= Math.round(faceCx + faceW * 0.4); x++) {
      if (x < 0 || x >= w || !bm[row * w + x]) continue
      if (nl < 0) nl = x
      nr = x
    }
    const allowed = dilate(Nm, w, h, 2)
    for (let y = 0; y < Math.min(h, Math.round(chinY)); y++)
      for (let x = 0; x < w; x++) {
        const i = y * w + x
        if (y < eyeLine || nl < 0 || x < nl - 2 || x > nr + 2) allowed[i] = 0
        else allowed[i] = 1
      }
    clip(B, allowed)
    if (T) clip(T, allowed)
  }

  // hair the illustration shows but no drawn part covers (the model drew twin tails thinner, or a lock in a
  // different place) would open a hole where the illustration had hair: take those pixels from the illustration
  // itself. Over the hairless character they go on the front hair, elsewhere on the back hair.
  if (hairO && fgO && (front || back) && !complete) {
    const fa = front ? alphaMask(front, 128) : new Uint8Array(n)
    const ba = back ? alphaMask(back, 128) : new Uint8Array(n)
    const nIn = erode(Nm, w, h, 2)
    const gap = new Uint8Array(n)
    const hz = erode(hairO, w, h, 1)
    // (head wear is its own part now: never patch a ribbon into the hair)
    const accZ = accO ? dilate(accO, w, h, 3) : null
    for (let i = 0; i < n; i++) if (hz[i] && !fa[i] && !(ba[i] && !nIn[i]) && !(accZ && accZ[i])) gap[i] = 1
    // ignore slivers along part borders; keep real holes
    const cc = components(gap, w, h)
    const minA = Math.max(60, Math.round(n * 0.00012))
    const keep = new Set(cc.comps.filter((c) => c.area >= minA).map((c) => c.label))
    let gapN = 0
    for (let i = 0; i < n; i++) {
      gap[i] = keep.has(cc.labels[i]) ? 1 : 0
      gapN += gap[i]
    }
    if (gapN > 0) {
      const mt = matte(O, fgO)
      const soft = smoothAlpha(dilate(gap, w, h, 3), w, h, 1.2, 1.6)
      const over = dilate(nIn, w, h, 1)
      const toFront = makeImg(w, h)
      const toBack = makeImg(w, h)
      let nf = 0
      let nb = 0
      for (let i = 0; i < n; i++) {
        const a = soft[i] * mt.alpha[i]
        if (a <= 0.01) continue
        const T = over[i] ? toFront : toBack
        over[i] ? nf++ : nb++
        const j = i * 4
        T.data[j] = mt.color.data[j]
        T.data[j + 1] = mt.color.data[j + 1]
        T.data[j + 2] = mt.color.data[j + 2]
        T.data[j + 3] = Math.round(a * 255)
      }
      // the patch goes under the drawn part (its drawn edge stays on top)
      const under = (dst: Img | null, P: Img, cnt: number): Img | null => {
        if (cnt < minA) return dst
        if (!dst) return P
        const o = makeImg(w, h)
        for (let i = 0; i < n; i++) {
          const j = i * 4
          const at = dst.data[j + 3] / 255
          const ab = P.data[j + 3] / 255
          const oa = at + ab * (1 - at)
          if (oa <= 0) continue
          for (let c = 0; c < 3; c++) o.data[j + c] = (dst.data[j + c] * at + P.data[j + c] * ab * (1 - at)) / oa
          o.data[j + 3] = oa * 255
        }
        return o
      }
      front = under(front, toFront, nf)
      back = under(back, toBack, nb)
      notes.push(`hair-patch:${gapN}`)
    }
  }

  let seq = 0
  const make = (name: string, role: MbLayer['role'], src: Img, depth: number, extra: Partial<MbLayer> = {}): BuiltLayer | null => {
    // crop to the part's own pixels (a full-canvas texture per part costs download, GPU memory and deform time)
    const a = new Uint8Array(n)
    for (let i = 0; i < n; i++) a[i] = src.data[i * 4 + 3] > 3 ? 255 : 0
    const cut = cutout(src, a)
    if (!cut) return null
    return { meta: { id: `${role}-${seq++}`, name, role, group: role === 'body' ? 'body' : 'head', rect: cut.rect, depth, visible: true, opacity: 1, ...extra }, img: cut.img }
  }
  /**
   * The body from one complete drawing per layer (upper body, lower body, each arm): nothing is cut. Used when the
   * pieces fit together into the body the illustration shows; otherwise null.
   */
  const armOk = { L: false, R: false }
  let neckImg: Img | null = null
  let armsInUpper = false
  // the good arm drawings whose arm the upper body also carries: where they are, for filling the upper body in
  const armsInUpperM: Mask[] = []
  let Ukept: Img | null = null
  const LOOK_DIFF = 0.3
  const wholeBody = (): BuiltLayer[] | null => {
    if (!input.upperBody || !input.lowerBody || !B) return null
    const allow = dilate(Nm, w, h, 4)
    const reg = (src: Img | undefined, name: string) => {
      if (!src) return null
      const img = registerPart(O, src, input.key, refN, undefined, notes, name, true)
      dropStrayLines(img)
      dropOutside(img, allow, 0.5)
      const m = alphaMask(img, 128)
      const a = count(m)
      if (a < n * 0.002) return null
      let k = 0
      for (let i = 0; i < n; i++) if (m[i] && allow[i]) k++
      notes.push(`q:${name}:${(k / a).toFixed(2)}`, `qw:${name}:${Math.min(1, (k / a - 0.9) / 0.1 * 0.07 + 0.93).toFixed(2)}`)
      if (k / a >= 0.9) return img
      // drawn a little past the character's outline (a cape or a skirt flaring out into the background): what sticks
      // out goes, with an outline at the cut, and the look check below decides whether the pieces are used
      if (k / a >= 0.72 && (name === 'upper' || name === 'lower')) {
        clip(img, allow)
        notes.push(`body-trim:${name}`)
        return img
      }
      return null
    }
    const U = reg(input.upperBody, 'upper')
    Ukept = U
    let Lo = reg(input.lowerBody, 'lower')
    // a lower body that reaches up to the head is the whole figure drawn again: drawn once more
    if (Lo) {
      // (told by the face: a lower body has nothing where the face is)
      const lm = alphaMask(Lo, 128)
      let inFace = 0
      for (let y = Math.max(0, Math.round(eyeLine - lowerH * 0.3)); y < Math.round(chinY - lowerH * 0.2); y++)
        for (let x = Math.round(faceCx - faceW * 0.3); x <= Math.round(faceCx + faceW * 0.3); x++) if (x >= 0 && x < w && lm[y * w + x]) inFace++
      if (inFace > faceW * lowerH * 0.15) {
        notes.push('qw:lower:0', 'lower-is-whole')
        Lo = null
      }
    }
    if (!U || !Lo) return (notes.push('whole-body-skip:fit'), null)
    // no head on the upper body (the neck stays a narrow column)
    {
      const bm = alphaMask(B, 128)
      const row = Math.min(h - 1, Math.round(chinY + lowerH * 0.2))
      let nl = -1
      let nr = -1
      for (let x = Math.round(faceCx - faceW * 0.4); x <= Math.round(faceCx + faceW * 0.4); x++) {
        if (x < 0 || x >= w || !bm[row * w + x]) continue
        if (nl < 0) nl = x
        nr = x
      }
      const um = alphaMask(U, 24)
      for (let y = 0; y < Math.min(h, Math.round(chinY)); y++)
        for (let x = 0; x < w; x++) if (um[y * w + x] && (y < eyeLine || nl < 0 || x < nl - 3 || x > nr + 3)) U.data[(y * w + x) * 4 + 3] = 0
      // the neck must be there (under the chin the back hair would show through)
      if (nl >= 0) {
        let k = 0
        let a = 0
        for (let y = Math.round(chinY - lowerH * 0.1); y < Math.round(chinY + lowerH * 0.35); y++)
          for (let x = nl; x <= nr; x++) if (bm[y * w + x]) (a++, U.data[(y * w + x) * 4 + 3] > 128 && k++)
        if (a && k / a < 0.8) {
          // a neck drawn on its own fills in (under the head and the collar)
          const N2 = input.neck ? registerPart(O, input.neck, input.key, refN, undefined, notes, 'neck', true) : null
          let ok = false
          if (N2) {
            dropOutside(N2, dilate(Nm, w, h, 4), 0.5)
            const nm = alphaMask(N2, 128)
            let k2 = 0
            let tot = 0
            for (let y = Math.round(chinY - lowerH * 0.1); y < Math.round(chinY + lowerH * 0.35); y++)
              for (let x = nl; x <= nr; x++) if (bm[y * w + x]) (tot++, (nm[y * w + x] || U.data[(y * w + x) * 4 + 3] > 128) && k2++)
            // and it is a neck: narrow, not a whole body
            const nb = bbox(nm, w, h)
            ok = !!nb && tot > 0 && k2 / tot >= 0.85 && nb.w < faceW * 0.9 && nb.y + nb.h < chinY + lowerH * 1.6
            notes.push(`neck:${tot ? (k2 / tot).toFixed(2) : '-'}`)
          }
          if (!ok) {
            notes.push(`qw:upper:0`, 'qw:neck:0', 'whole-body-skip:neck')
            return null
          }
          neckImg = N2
        }
      }
    }
    const arms: { img: Img; side: 'L' | 'R'; both?: boolean }[] = []
    for (const [src, sd] of [
      [input.armL, 'L'],
      [input.armR, 'R']
    ] as const) {
      const im = reg(src, `arm${sd}`)
      if (!im) continue
      const am = alphaMask(im, 128)
      const bb = bbox(am, w, h)
      // a real arm hangs from a shoulder on its own side and is narrow (not the whole body drawn again)
      const bbB = bbox(alphaMask(B, 128), w, h)
      const shapeOk =
        !!bb && !!bbB && bb.y <= chinY + lowerH * (sd ? 0.8 : 1.6) && bb.h >= lowerH * (sd ? 0.7 : 1.8) &&
        (sd === 'L' ? bb.x + bb.w / 2 <= faceCx - faceW * 0.45 : bb.x + bb.w / 2 >= faceCx + faceW * 0.45) &&
        count(am) <= count(alphaMask(B, 128)) * 0.22 && bb.w <= bbB.w * 0.5
      // not an arm (the whole body drawn again): drawn once more by the app
      if (!shapeOk) {
        notes.push(`qw:arm${sd}:0`)
        continue
      }
      arms.push({ img: im, side: sd })
      armOk[sd] = true
    }
    // an upper body drawn with its arms keeps them (no second copy as arm layers): told by the hand, which hangs
    // beside the hips where an armless upper body has nothing
    {
      const um = alphaMask(U, 128)
      for (let k = arms.length - 1; k >= 0; k--) {
        const m = alphaMask(arms[k].img, 128)
        const bb = bbox(m, w, h)!
        let o = 0
        let a = 0
        let oAll = 0
        let aAll = 0
        for (let i = 0; i < n; i++) if (m[i]) (aAll++, um[i] && oAll++)
        for (let y = Math.round(bb.y + bb.h * 0.8); y < bb.y + bb.h; y++)
          for (let x = bb.x; x < bb.x + bb.w; x++) if (m[y * w + x]) (a++, um[y * w + x] && o++)
        if (o > a * 0.5 || oAll > aAll * 0.75) {
          armsInUpperM.push(m)
          arms.splice(k, 1)
          armsInUpper = true
          notes.push('arms-in-upper')
        }
      }
    }
    // an arm that was not drawn on its own, with an upper body drawn without arms: the arm is the whole body drawing
    // where the upper body has nothing (it lies on top of everything there, so its outline is its own)
    if (!armsInUpper && !arms.length) {
      // hands held together in front: the arms are one piece across the middle (only following the body)
      const um0 = dilate(alphaMask(U, 128), w, h, 2)
      const bm0 = alphaMask(B, 128)
      const r0 = Math.max(2, Math.round(faceW * 0.02))
      const d0 = new Uint8Array(n)
      for (let i = 0; i < n; i++) d0[i] = bm0[i] && !um0[i] && i / w > chinY ? 1 : 0
      const op0 = and(dilate(erode(d0, w, h, r0), w, h, r0 + 2), bm0)
      const cc0 = components(op0, w, h)
      const across = cc0.comps.filter((c) => c.area > n * 0.004 && c.x0 < rig.hip.x - faceW * 0.1 && c.x1 > rig.hip.x + faceW * 0.1)
      if (across.length) {
        const img = makeImg(w, h)
        const keep = new Set(cc0.comps.filter((c) => c.area > n * 0.004).map((c) => c.label))
        for (let i = 0; i < n; i++) if (keep.has(cc0.labels[i])) img.data.set(B.data.subarray(i * 4, i * 4 + 4), i * 4)
        arms.push({ img, side: 'L', both: true })
        notes.push('arm-from-body:both')
      }
    }
    if (!armsInUpper && !arms.some((a) => a.both)) {
      const um = dilate(alphaMask(U, 128), w, h, 2)
      const bmA = alphaMask(B, 128)
      const r = Math.max(2, Math.round(faceW * 0.02))
      for (const sx of ['L', 'R'] as const) {
        if (arms.some((a) => a.side === sx)) continue
        const d = new Uint8Array(n)
        for (let i = 0; i < n; i++) d[i] = bmA[i] && !um[i] && i / w > chinY && ((i % w) < rig.hip.x) === (sx === 'L') ? 1 : 0
        const op = and(dilate(erode(d, w, h, r), w, h, r + 2), bmA)
        const cc = components(op, w, h)
        const c = cc.comps.sort((p, q) => q.area - p.area)[0]
        if (!c || c.area < n * 0.004) continue
        const bh = c.y1 - c.y0
        if (c.y0 > chinY + lowerH * 2.6 || bh < lowerH * (sd ? 0.7 : 1.8)) continue
        const img = makeImg(w, h)
        for (let i = 0; i < n; i++) if (cc.labels[i] === c.label) img.data.set(B.data.subarray(i * 4, i * 4 + 4), i * 4)
        arms.push({ img, side: sx })
        notes.push(`arm-from-body:${sx}`)
      }
    }
    // together they must make the body of the illustration (the regular body drawing): else the pieces are not used
    const bm = and(alphaMask(B, 128), belowChin)
    const bmD = dilate(bm, w, h, 4)
    const measure = () => {
      const C = overAll(w, h, [Lo, ...(neckImg ? [neckImg] : []), U, ...arms.map((a) => a.img)])
      const cm = and(alphaMask(C, 128), belowChin)
      let hit = 0
      let bA = 0
      let cIn = 0
      let cA = 0
      for (let i = 0; i < n; i++) {
        if (bm[i]) (bA++, cm[i] && hit++)
        if (cm[i]) (cA++, bmD[i] && cIn++)
      }
      // and it must look like the body: put together, the pieces show the same colours as the whole body drawing
      // (shapes alone pass a lower body drawn shrunk with invented shoes, or a skirt that lost its shape)
      // (per piece, over what of it shows: a lower body drawn shrunk with invented shoes shows only a few rows below
      // the jacket, but those rows are all wrong)
      const order = [Lo, ...(neckImg ? [neckImg] : []), U, ...arms.map((a) => a.img)]
      let worst = 0
      const badM = new Uint8Array(n)
      const above = new Uint8Array(n)
      for (let k = order.length - 1; k >= 0; k--) {
        const P = order[k]
        let vis = 0
        let bad = 0
        for (let i = 0; i < n; i++) {
          if (P.data[i * 4 + 3] < 128) continue
          if (!above[i] && bm[i]) {
            vis++
            const j = i * 4
            if (Math.abs(P.data[j] - B!.data[j]) + Math.abs(P.data[j + 1] - B!.data[j + 1]) + Math.abs(P.data[j + 2] - B!.data[j + 2]) > 90) (bad++, (badM[i] = 1))
          }
        }
        for (let i = 0; i < n; i++) if (P.data[i * 4 + 3] >= 128) above[i] = 1
        if (vis > n * 0.002) worst = Math.max(worst, bad / vis)
      }
      // and the biggest solid patch that looks different (bare shoulders drawn on a jacket), in face areas
      const bcc = components(dilate(erode(badM, w, h, 3), w, h, 3), w, h)
      const blob = bcc.comps.reduce((a, c) => Math.max(a, c.area), 0) / Math.max(1, faceW * faceW)
      return { cm, cov: bA ? hit / bA : 0, prec: cA ? cIn / cA : 0, diff: worst, blob }
    }
    let { cm, cov, prec, diff, blob } = measure()
    // nearly there, with a small piece missing (the hands an upper body was drawn without, a skirt the lower body
    // lost): that piece comes from the whole body drawing, onto the piece it joins
    if (cov >= 0.85 && cov < 0.995 && prec >= 0.92) {
      const miss = sub(bm, dilate(cm, w, h, 1))
      const cc = components(miss, w, h)
      const um = alphaMask(U, 128)
      const lm = alphaMask(Lo, 128)
      let added = 0
      for (const c of cc.comps) {
        if (c.area < n * 0.0003) continue
        const one = new Uint8Array(n)
        for (let i = 0; i < n; i++) if (cc.labels[i] === c.label) one[i] = 1
        const ring = sub(dilate(one, w, h, 3), one)
        let tu = 0
        let tl = 0
        for (let i = 0; i < n; i++) if (ring[i]) (um[i] && tu++, lm[i] && tl++)
        if (!tu && !tl) continue
        const T: Img = tu >= tl ? U : Lo
        const grow = dilate(one, w, h, 2)
        for (let i = 0; i < n; i++)
          if (grow[i] && B.data[i * 4 + 3] > T.data[i * 4 + 3]) (T.data.set(B.data.subarray(i * 4, i * 4 + 4), i * 4), added++)
      }
      if (added) {
        ;({ cm, cov, prec, diff, blob } = measure())
        notes.push(`whole-body-patch:${added}`)
      }
    }
    void cm
    // nothing missing (an arm left out) and nothing extra
    notes.push(`whole-body:${cov.toFixed(2)}/${prec.toFixed(2)}/${diff.toFixed(3)}/${blob.toFixed(3)}`)
    // (after patching nothing may be missing: a pair of hands or a hole in a shoulder shows at once)
    if (cov < 0.98 || prec < 0.92 || diff > LOOK_DIFF || blob > 0.045) return null
    // the hip: half way through the band where upper and lower body overlap
    const um = alphaMask(U, 128)
    const lm = alphaMask(Lo, 128)
    const cx = Math.round(faceCx)
    let uBot = -1
    let lTop = -1
    for (let y = 0; y < h; y++) {
      let u = 0
      let l = 0
      for (let x = cx - Math.round(faceW * 0.3); x <= cx + Math.round(faceW * 0.3); x++) {
        if (x < 0 || x >= w) continue
        if (um[y * w + x]) u++
        if (lm[y * w + x]) l++
      }
      if (u) uBot = y
      if (l && lTop < 0) lTop = y
    }
    if (uBot < 0 || lTop < 0 || uBot < lTop) return (notes.push('whole-body-skip:gap'), null)
    rig.rigid = true
    rig.plant = true
    rig.hip = { x: rig.hip.x, y: Math.round((uBot + lTop) / 2) }
    const res: BuiltLayer[] = []
    const L1 = make('下半身', 'legs', Lo, 0)
    const L2 = make('上半身', 'body', U, 0)
    const L0 = neckImg ? make('首', 'body', neckImg, 0) : null
    if (L1) res.push({ ...L1, meta: { ...L1.meta, group: 'legs' } })
    if (L0) res.push({ ...L0, meta: { ...L0.meta, group: 'body' } })
    if (L2) res.push({ ...L2, meta: { ...L2.meta, group: 'body' } })
    for (const a of arms) {
      const m = alphaMask(a.img, 128)
      const bb = bbox(m, w, h)!
      const mid = (y0: number, y1: number) => {
        let sx = 0
        let k = 0
        for (let y = y0; y <= y1; y++) for (let x = bb.x; x < bb.x + bb.w; x++) if (m[y * w + x]) (sx += x), k++
        return k ? sx / k : bb.x + bb.w / 2
      }
      const shoulder = { x: Math.round(mid(bb.y, bb.y + Math.round(bb.h * 0.08))), y: Math.round(bb.y + bb.h * 0.05) }
      const hand = { x: Math.round(mid(bb.y + Math.round(bb.h * 0.9), bb.y + bb.h - 1)), y: bb.y + bb.h }
      // hands held together in front: the arm only follows the body
      const across = a.both || (a.side === 'L' ? bb.x + bb.w > faceCx + faceW * 0.1 : bb.x < faceCx - faceW * 0.1)
      const l = make(a.both ? '両腕' : a.side === 'L' ? '左腕' : '右腕', 'arm', a.img, 0.02, { side: a.both ? undefined : a.side, group: 'body', arm: { shoulder, hand, swing: !across } })
      if (l) res.push(l)
    }
    notes.push(`whole-body-layers:${res.length}`)
    return res
  }
  /**
   * The body as several layers, the Live2D way: arms on their own (they swing from the shoulders) over the torso drawn
   * without them, and on a full-body figure the legs apart from the upper body (they stay on the floor). The layers meet
   * where both move alike, so no seam opens.
   */
  const bodyLayers = (Bimg: Img): BuiltLayer[] => {
    const res: BuiltLayer[] = []
    const whole = wholeBody()
    if (whole) return whole
    // new builds never cut the body apart: when the pieces do not fit, it is one whole drawing (moved rigidly)
    if (complete) {
      rig.rigid = true
      rig.plant = false
      const l = make('体', 'body', Bimg, 0)
      if (l) res.push(l)
      notes.push('body-whole')
      return res
    }
    const bm = alphaMask(Bimg, 128)
    const bbB = bbox(bm, w, h)
    // ---- arms: where the regular body differs from the armless one ----
    let torso: Img = Bimg
    const armLayers: BuiltLayer[] = []
    // a drawing that does not sit on the body (reframed, a different figure) would change the torso: not used
    const qArms = Number(notes.find((x) => x.startsWith('q:arms:'))?.split(':')[2] ?? 0)
    if (T && qArms < 0.85) notes.push('arms-skip:fit')
    if (T && qArms >= 0.85) {
      const tm = alphaMask(T, 128)
      const diff = new Uint8Array(n)
      for (let i = 0; i < n; i++) {
        if (!bm[i]) continue
        const j = i * 4
        const d = Math.abs(Bimg.data[j] - T.data[j]) + Math.abs(Bimg.data[j + 1] - T.data[j + 1]) + Math.abs(Bimg.data[j + 2] - T.data[j + 2])
        if (!tm[i] || d > 80) diff[i] = 1
      }
      // lines that moved by a pixel are no arm: open the mask, then keep big pieces below the chin
      const r = Math.max(2, Math.round(faceW * 0.015))
      const opened = dilate(erode(diff, w, h, r), w, h, r)
      const cc = components(opened, w, h)
      const big = cc.comps.filter((c) => c.area > n * 0.003 && c.cy > chinY + lowerH * 0.4)
      const total = big.reduce((a, c) => a + c.area, 0)
      const bodyA = count(bm)
      if (big.length && total > bodyA * 0.04 && total < bodyA * 0.45) {
        // fill the gaps the opening cut into the arm (fingers, sleeve folds) and take its outline along
        const keep = new Set(big.map((c) => c.label))
        const am = new Uint8Array(n)
        for (let i = 0; i < n; i++) if (keep.has(cc.labels[i])) am[i] = 1
        const armM = and(dilate(fillHoles(close(am, w, h, r * 2), w, h), w, h, 2), bm)
        const parts: { m: Uint8Array; side?: 'L' | 'R'; both: boolean }[] = []
        const acc = components(armM, w, h)
        const pieces = acc.comps.filter((c) => c.area > n * 0.002)
        // one piece reaching across the middle = arms held together in front (hands clasped): one layer, no swing
        const across = pieces.find((c) => c.x0 < faceCx - faceW * 0.25 && c.x1 > faceCx + faceW * 0.25)
        if (across) {
          const m = new Uint8Array(n)
          for (let i = 0; i < n; i++) if (armM[i]) m[i] = 1
          parts.push({ m, both: true })
        } else
          for (const sd of ['L', 'R'] as const) {
            const m = new Uint8Array(n)
            let k = 0
            for (const c of pieces) {
              if ((c.cx < faceCx) !== (sd === 'L')) continue
              for (let i = 0; i < n; i++) if (acc.labels[i] === c.label) (m[i] = 1), k++
            }
            if (k > n * 0.002) parts.push({ m, side: sd, both: false })
          }
        // a real arm hangs from the shoulder: it starts near the neck and is long. Only hands or a stray piece of
        // sleeve (the drawing kept the sleeves) would turn about a wrist and come apart from the sleeve.
        const realArm = (m: Uint8Array) => {
          const bb = bbox(m, w, h)
          return !!bb && bb.y < chinY + lowerH * 1.6 && bb.h > lowerH * 1.8 && components(m, w, h).comps.filter((c) => c.area > n * 0.001).length === 1
        }
        if (!parts.every((pt) => pt.both || realArm(pt.m)) || (parts.length === 1 && !parts[0].both)) {
          notes.push('arms-skip:shape')
          parts.length = 0
        }
        if (parts.length) {
          // the torso: the armless drawing, plus whatever of the regular body is neither arm nor covered by it
          torso = cloneImg(T)
          for (let i = 0; i < n; i++)
            if (bm[i] && !armM[i] && T.data[i * 4 + 3] < 128) torso.data.set(Bimg.data.subarray(i * 4, i * 4 + 4), i * 4)
          for (const pt of parts) {
            const img = makeImg(w, h)
            for (let i = 0; i < n; i++) if (pt.m[i]) img.data.set(Bimg.data.subarray(i * 4, i * 4 + 4), i * 4)
            const bb = bbox(pt.m, w, h)!
            // shoulder: middle of the arm's top rows; hand: middle of its bottom rows
            const mid = (y0: number, y1: number) => {
              let sx = 0
              let k = 0
              for (let y = y0; y <= y1; y++) for (let x = bb.x; x < bb.x + bb.w; x++) if (pt.m[y * w + x]) (sx += x), k++
              return k ? sx / k : bb.x + bb.w / 2
            }
            const hgt = bb.h
            const shoulder = { x: Math.round(mid(bb.y, bb.y + Math.round(hgt * 0.08))), y: Math.round(bb.y + hgt * 0.05) }
            const hand = { x: Math.round(mid(bb.y + Math.round(hgt * 0.9), bb.y + hgt - 1)), y: bb.y + hgt }
            if (pt.both) {
              const l = make('両腕', 'arm', img, 0.02, { arm: { shoulder, hand, swing: false } })
              if (l) armLayers.push(l)
              continue
            }
            // two rigid pieces per arm, like a cut-out puppet: shoulder to elbow, and elbow to hand drawn over it.
            // The upper arm runs on under the forearm; the forearm fades in over a short band across the elbow.
            const len = Math.max(1, Math.hypot(hand.x - shoulder.x, hand.y - shoulder.y))
            const ux = (hand.x - shoulder.x) / len
            const uy = (hand.y - shoulder.y) / len
            const se = 0.47
            const elbow = { x: Math.round(shoulder.x + ux * len * se), y: Math.round(shoulder.y + uy * len * se) }
            const up = makeImg(w, h)
            const fo = makeImg(w, h)
            for (let i = 0; i < n; i++) {
              if (!img.data[i * 4 + 3]) continue
              const t = ((i % w) - shoulder.x) * ux + (((i / w) | 0) - shoulder.y) * uy
              const sN = t / len
              if (sN < se + 0.1) up.data.set(img.data.subarray(i * 4, i * 4 + 4), i * 4)
              if (sN >= se - 0.06) {
                fo.data.set(img.data.subarray(i * 4, i * 4 + 4), i * 4)
                const f = Math.min(1, (sN - (se - 0.06)) / 0.06)
                fo.data[i * 4 + 3] = Math.round(fo.data[i * 4 + 3] * f)
              }
            }
            const nm = pt.side === 'L' ? '左' : '右'
            const base = { shoulder, hand, elbow, swing: true }
            const l1 = make(`${nm}の上腕`, 'arm', up, 0.02, { side: pt.side, arm: { ...base, seg: 'upper' } })
            const l2 = make(`${nm}の前腕・手`, 'arm', fo, 0.02, { side: pt.side, arm: { ...base, seg: 'fore' } })
            if (l1) armLayers.push(l1)
            if (l2) armLayers.push(l2)
          }
          notes.push(`arms:${parts.map((p) => (p.both ? 'both' : p.side)).join('')}`)
        }
      } else notes.push(`arms-skip:${(total / Math.max(1, bodyA)).toFixed(2)}`)
    }
    // ---- full figure: where the waist is, and whether there is enough below it to stand on ----
    if (bbB) {
      const bottom = bbB.y + bbB.h
      const tmask = alphaMask(torso, 128)
      let waist = Math.round(chinY + lowerH * 2.7)
      // the narrowest row of the torso (without arms) between chest and hips (a minimum at the very top of the range
      // is the armpit, not the waist)
      const y0 = sd ? Math.round(chinY + (bottom - chinY) * 0.25) : Math.round(chinY + lowerH * 2.2)
      const y1 = sd ? Math.round(chinY + (bottom - chinY) * 0.6) : Math.min(Math.round(chinY + lowerH * 4.5), bottom - Math.round(lowerH))
      if (sd) waist = Math.round(chinY + (bottom - chinY) * 0.4)
      if (armLayers.length && y1 > y0 + 10) {
        const wid: number[] = []
        for (let y = y0; y <= y1; y++) {
          let l = Math.round(faceCx)
          let r = l
          if (!tmask[y * w + l]) {
            wid.push(Infinity)
            continue
          }
          while (l > 0 && tmask[y * w + l - 1]) l--
          while (r < w - 1 && tmask[y * w + r + 1]) r++
          wid.push(r - l)
        }
        let best = Infinity
        let bk = -1
        for (let k = 4; k < wid.length - 4; k++) {
          let s2 = 0
          for (let q = -4; q <= 4; q++) s2 += wid[k + q]
          if (s2 < best) (best = s2), (bk = k)
        }
        if (bk > 10 && bk < wid.length - 10) waist = y0 + bk
      }
      // cut the torso in two rigid pieces: the lower one stands, the upper one turns about the cut. On a bust shot
      // the cut sits a little above the frame's bottom edge, so that edge never lifts off it.
      const full = bottom - waist > lowerH * 1.6
      const cut = full ? waist : Math.min(waist, bottom - Math.round(lowerH * 0.8))
      if (cut > chinY + lowerH * 1.2 && bottom - cut > lowerH * 0.4) {
        rig.rigid = true
        rig.plant = true
        rig.hip = { x: rig.hip.x, y: cut }
        notes.push(`${full ? 'plant' : 'rigid'}:${cut}`)
        const up = makeImg(w, h)
        const lo = makeImg(w, h)
        const F = Math.max(8, Math.round(lowerH * 0.12))
        const G = Math.round(lowerH * 0.6)
        for (let i = 0; i < n; i++) {
          if (!torso.data[i * 4 + 3]) continue
          const y = (i / w) | 0
          if (y < cut + F) {
            up.data.set(torso.data.subarray(i * 4, i * 4 + 4), i * 4)
            if (y > cut) up.data[i * 4 + 3] = Math.round(up.data[i * 4 + 3] * (1 - (y - cut) / F))
          }
          // the lower piece runs on well up under the upper one: whatever the upper piece does, no gap opens
          if (y >= cut - G) lo.data.set(torso.data.subarray(i * 4, i * 4 + 4), i * 4)
        }
        const L1 = make('下半身', 'legs', lo, 0)
        const L2 = make('上半身', 'body', up, 0)
        if (L1) res.push(L1)
        if (L2) res.push(L2)
        res.push(...armLayers)
        for (const l of res) l.meta.group = l.meta.role === 'legs' ? 'legs' : 'body'
        return res
      }
    }
    const tl = make(armLayers.length ? '上半身' : '体', 'body', torso, 0)
    if (tl) res.push(tl)
    res.push(...armLayers)
    for (const l of res) l.meta.group = 'body'
    return res
  }
  const side = (m: Mask) => {
    let lx = 0
    let ln = 0
    let rx = 0
    let rn = 0
    for (let i = 0; i < n; i++)
      if (m[i] && i / w > chinY) {
        const x = i % w
        if (x < faceCx) (lx += x), ln++
        else (rx += x), rn++
      }
    return { ln, rn, lx: ln ? lx / ln : faceCx - faceW * 0.6, rx: rn ? rx / rn : faceCx + faceW * 0.6 }
  }

  // ---- head wear, drawn as its own part: decided here (before the hair is cut into locks) ----
  let A: Img | null = null
  {
    if (input.accessories) {
      A = registerPart(O, input.accessories, input.key, refO, accO && hairO ? { allow: dilate(or(hairO, accO), w, h, 4), cover: accO } : undefined, [], 'acc')
      const am = alphaMask(A, 128)
      const drawn = count(am)
      if (accO) {
        // share of the drawing that lies on head wear the illustration has; invented extras are cut off
        const zone = dilate(accO, w, h, Math.max(6, Math.round(faceW * 0.1)))
        let on = 0
        for (let i = 0; i < n; i++) if (am[i] && zone[i]) on++
        const q = drawn ? on / drawn : 0
        notes.push(`q:acc:${q.toFixed(2)}`)
        // a drawn piece that touches real head wear and matches the illustration where it lies stays whole: animal
        // ears and the like are often painted "hair" in the part map, and cutting them to it leaves only a scrap
        const keepWhole = new Set<number>()
        if (fgO) {
          const cc = components(am, w, h)
          for (const c of cc.comps) {
            if (c.area < n * 0.0003) continue
            let inZ = 0
            let inFg = 0
            let diff = 0
            for (let i = 0; i < n; i++) {
              if (cc.labels[i] !== c.label) continue
              if (zone[i]) inZ++
              if (fgO[i]) inFg++
              const j = i * 4
              diff += Math.abs(A.data[j] - O.data[j]) + Math.abs(A.data[j + 1] - O.data[j + 1]) + Math.abs(A.data[j + 2] - O.data[j + 2])
            }
            if (inZ >= c.area * 0.1 && inFg >= c.area * 0.9 && diff / c.area < 90) keepWhole.add(c.label)
          }
          if (keepWhole.size) {
            for (let i = 0; i < n; i++) if (keepWhole.has(cc.labels[i])) zone[i] = 1
            // the soft rim around a kept piece
            const kz = dilate(zone, w, h, 2)
            for (let i = 0; i < n; i++) zone[i] = kz[i]
          }
        }
        if (complete) dropOutside(A, zone, 0.3)
        else for (let i = 0; i < n; i++) if (!zone[i]) A.data[i * 4 + 3] = 0
        // a drawing that is mostly something else (the whole character, hair) is not used: the head wear is then cut
        // from the illustration below, exactly as drawn there
        if (q < 0.8 || count(alphaMask(A, 128)) < count(accO) * 0.4) A = null
      } else if (drawn < n * 0.0004) A = null
    }
    // the illustration has head wear but no usable drawing of it: cut it from the illustration so it is not lost
    // ...unless the drawn hair already carries it (a hair tie drawn with the ponytail): a piece cut from the
    // illustration brings the backdrop along its edge and would only double what the hair shows
    let inHair = 0
    if (!A && accO) {
      let tot = 0
      for (let i = 0; i < n; i++) {
        if (!accO[i]) continue
        tot++
        if ((front && front.data[i * 4 + 3] >= 128) || (back && back.data[i * 4 + 3] >= 128)) inHair++
      }
      if (inHair >= tot * 0.7) notes.push('acc-in-hair')
      else inHair = 0
    }
    if (!A && accO && !inHair) {
      A = cloneImg(O)
      // only what the hairless drawing does not have: the part map's head wear often takes in the ear or skin beside
      // a hair tie, which would then float as a loose piece
      const own = new Uint8Array(n)
      for (let i = 0; i < n; i++) {
        const j = i * 4
        const d = N.data[j + 3] < 128 ? 999 : Math.abs(O.data[j] - N.data[j]) + Math.abs(O.data[j + 1] - N.data[j + 1]) + Math.abs(O.data[j + 2] - N.data[j + 2])
        own[i] = accO[i] && d > 60 ? 1 : 0
      }
      const soft = smoothAlpha(dilate(own, w, h, 1), w, h, 0.9, 1.8)
      for (let i = 0; i < n; i++) A.data[i * 4 + 3] = Math.round(A.data[i * 4 + 3] * soft[i])
      notes.push('acc-from-illustration')
    }
    if (A) {
      // solid pieces only: faint ghost outlines of the rest of the character are thin lines with no solid core
      {
        // (on a small head a hairpin is only a few pixels wide: the test scales with the face)
        const tinyHead = faceW < w * 0.2
        const core = erode(alphaMask(A, 200), w, h, tinyHead ? 1 : 2)
        const m0 = alphaMask(A, 24)
        const c0 = components(m0, w, h)
        const coreN = new Float64Array(c0.comps.length + 2)
        for (let i = 0; i < n; i++) if (core[i] && c0.labels[i]) coreN[c0.labels[i]]++
        const keep = new Set(c0.comps.filter((c) => coreN[c.label] >= Math.max(tinyHead ? 8 : 30, c.area * 0.2)).map((c) => c.label))
        for (let i = 0; i < n; i++) if (m0[i] && !keep.has(c0.labels[i])) A.data[i * 4 + 3] = 0
      }
      // the hair parts were drawn with the head wear on them: take it out of the hair, so it is not there twice when
      // the piece and the lock move a little apart, and continue the hair underneath from the hair around it
      // (not when every layer is drawn whole: the piece is pinned to the lock it sits on, so they move together)
      if (!complete) {
        const under = dilate(alphaMask(A, 40), w, h, 2)
        for (const H of [front, back]) {
          if (!H) continue
          const hm = alphaMask(H, 128)
          const kept = sub(hm, under)
          const fillZ = and(under, fillHoles(close(kept, w, h, Math.max(4, Math.round(faceW * 0.05))), w, h))
          const known = erode(kept, w, h, 1)
          if (count(known) > 50) pushPull(H, known, fillZ)
          for (let i = 0; i < n; i++) {
            if (!under[i]) continue
            H.data[i * 4 + 3] = fillZ[i] ? 255 : 0
          }
        }
      }
    }
  }

  // thin strands of the back hair lying right under the front locks are those locks drawn a second time: when a lock
  // swings, its twin stays behind as a loose strand and a doubled outline. The body of the back hair stays.
  // drawn whole, the back hair only loses the strand edges the image model drew along the body's outline (hidden there
  // at rest, they show as a line once an arm or the upper body moves): a narrow band of plain hair along that outline
  if (back && complete) {
    // (the band follows the character's own outline below the chin; no line across at the chin row)
    const band = and(sub(dilate(Nm, w, h, 3), erode(Nm, w, h, 7)), alphaMask(back, 1))
    const y0 = Math.round(chinY + lowerH * 0.2)
    for (let i = 0; i < Math.min(n, y0 * w); i++) band[i] = 0
    if (count(band) > 50) {
      flattenLines(back, band, w, h, Math.max(6, Math.round(faceW * 0.03)), 0.9)
      notes.push(`back-edge:${count(band)}`)
    }
  }
  if (back && front && !complete) {
    const before = new Uint8Array(n)
    for (let i = 0; i < n; i++) before[i] = back.data[i * 4 + 3]
    const r = Math.max(4, Math.round(faceW * 0.035))
    const thick = dilate(erode(alphaMask(back, 128), w, h, r), w, h, r + 2)
    const cover = dilate(alphaMask(front, 128), w, h, 2)
    // whole strands go: one cut at the edge of the lock would leave its free end floating beside it
    const thin = new Uint8Array(n)
    for (let i = 0; i < n; i++) thin[i] = back.data[i * 4 + 3] && !thick[i] ? 1 : 0
    const cc = components(thin, w, h)
    const under = new Float64Array(cc.comps.length + 2)
    for (let i = 0; i < n; i++) if (thin[i] && cover[i]) under[cc.labels[i]]++
    const twin = new Set(cc.comps.filter((c) => under[c.label] >= c.area * 0.6).map((c) => c.label))
    let cut = 0
    for (let i = 0; i < n; i++) {
      // a strand mostly out in the open is real back hair and stays whole
      if (!thin[i] || !twin.has(cc.labels[i])) continue
      back.data[i * 4 + 3] = 0
      cut++
    }
    // thicker copies (a curl drawn again under the lock) end in tips that poke out past the lock once it swings:
    // under the locks the back hair keeps only its broad mass, as plain hair colour without strand lines
    const r2 = Math.max(6, Math.round(faceW * 0.07))
    const broad = dilate(erode(alphaMask(back, 128), w, h, r2), w, h, r2 + 2)
    for (let i = 0; i < n; i++) {
      if (!back.data[i * 4 + 3] || broad[i] || !cover[i]) continue
      back.data[i * 4 + 3] = 0
      cut++
    }
    // what lies inside the remaining back hair's outline comes back (as plain under-hair, below): removed, it would
    // open a see-through gap beside the face when the lock above swings. Only tips standing out past it stay away.
    {
      const kept = alphaMask(back, 128)
      const shape = fillHoles(close(kept, w, h, Math.max(6, Math.round(faceW * 0.08))), w, h)
      let back2 = 0
      for (let i = 0; i < n; i++)
        if (!back.data[i * 4 + 3] && before[i] && shape[i]) {
          back.data[i * 4 + 3] = before[i]
          back2++
          cut--
        }
      if (back2) notes.push(`back-refill:${back2}`)
    }
    // beside the face, under the front hair, where neither back hair nor the hairless character is: when a side
    // lock swings in, the backdrop would show there. Fill it with plain under-hair taken from the front hair.
    const fbb = bbox(alphaMask(front, 128), w, h)
    if (hairO && fbb && fbb.y + fbb.h > chinY + lowerH * 0.8) {
      const hid = erode(alphaMask(front, 200), w, h, 1)
      const yMax = Math.round(chinY - lowerH * 0.1)
      const gap = new Uint8Array(n)
      let gn = 0
      for (let i = 0; i < n; i++) {
        if (((i / w) | 0) > yMax) break
        if (hid[i] && hairO[i] && !Nm[i] && back.data[i * 4 + 3] < 128) (gap[i] = 1), gn++
      }
      if (gn > 50) {
        const tmp = cloneImg(front)
        flattenLines(tmp, gap, w, h, Math.max(6, Math.round(faceW * 0.03)), 0.86)
        for (let i = 0; i < n; i++)
          if (gap[i]) {
            back.data.set(tmp.data.subarray(i * 4, i * 4 + 3), i * 4)
            back.data[i * 4 + 3] = 255
          }
        notes.push(`back-under:${gn}`)
      }
    }
    const deep = erode(alphaMask(front, 200), w, h, 1)
    for (let i = 0; i < n; i++) deep[i] = deep[i] && back.data[i * 4 + 3] ? 1 : 0
    flattenLines(back, deep, w, h, Math.max(6, Math.round(faceW * 0.03)), 0.86)
    if (cut > n * 0.0005) notes.push(`back-twins:${cut}`)
    // behind the body and arms: image models draw the back hair with a strand edge exactly along the body's and the
    // sleeves' outline. Hidden there at rest, it shows as a line in the hair as soon as an arm or the upper body moves.
    // Plain under-hair there instead (the outline band too).
    if (B) {
      const hid = and(dilate(alphaMask(B, 200), w, h, 3), alphaMask(back, 1))
      if (count(hid) > 100) {
        flattenLines(back, hid, w, h, Math.max(6, Math.round(faceW * 0.03)), 0.86)
        notes.push(`back-behind-body:${count(hid)}`)
      }
    }
  }
  const out: BuiltLayer[] = []
  // ---- wings and tail: rigid pieces behind everything, turning about where they grow from the body ----
  if (input.wingsTail && fgO) {
    const WT = registerPart(O, input.wingsTail, input.key, refO, undefined, notes, 'wings', true)
    dropStrayLines(WT)
    dropOutside(WT, dilate(fgO, w, h, Math.max(6, Math.round(w * 0.012))), 0.5)
    const m = alphaMask(WT, 128)
    const cc = components(m, w, h)
    const bodyM = and(Nm, belowChin)
    const bbBody = bbox(bodyM, w, h)
    const pieces = cc.comps.filter((c) => c.area > n * 0.003)
    // a drawing that is mostly the character again is not wings
    const wtA = pieces.reduce((a, c) => a + c.area, 0)
    if (bbBody && pieces.length && pieces.length <= 4 && wtA < count(Nm) * 0.5) {
      const mid = rig.hip.x
      let k = 0
      for (const c of pieces) {
        const img = makeImg(w, h)
        const pm = new Uint8Array(n)
        for (let i = 0; i < n; i++) if (cc.labels[i] === c.label) (img.data.set(WT.data.subarray(i * 4, i * 4 + 4), i * 4), (pm[i] = 1))
        // the root: the part of the piece nearest the body's middle (where it grows from)
        const near = and(pm, dilate(bodyM, w, h, 4))
        const nb = bbox(count(near) > 20 ? near : pm, w, h)!
        const root = { x: Math.round(nb.x + nb.w / 2), y: Math.round(nb.y + nb.h / 2) }
        // below the waist and narrow = tail; beside the upper body = wing
        const tail = c.cy > chinY + lowerH * (sd ? 1 : 2.4) && c.y1 - c.y0 > (c.x1 - c.x0) * 0.8
        const side: 'L' | 'R' = c.cx < mid ? 'L' : 'R'
        const l = make(tail ? 'しっぽ' : side === 'L' ? '翼（左）' : '翼（右）', tail ? 'tail' : 'wing', img, -0.1, { side: tail ? undefined : side, group: 'body', swing: { root, kind: tail ? 'tail' : 'wing' } })
        if (l) (out.push(l), k++)
      }
      if (k) notes.push(`wings:${k}`)
    }
  }
  let hairBottom = chinY
  if (back) {
    const m = alphaMask(back)
    const bb = bbox(m, w, h)
    if (bb && count(m) > n * 0.002) {
      hairBottom = Math.max(hairBottom, bb.y + bb.h)
      const s = side(m)
      const len = Math.max(lowerH, bb.y + bb.h - eyeLine)
      // the back hair is one big lock: it sits mostly behind the body, so it sways as a whole (cut into strips it
      // would open straight seams); the locks people watch swing are the front ones
      void s
      {
        const l = make('後ろ髪', 'hairBack', back, -0.05, {
          clump: { root: { x: faceCx, y: eyeLine }, tip: { x: faceCx, y: eyeLine + len }, kind: 'back' }
        })
        if (l) out.push(l)
      }
    }
  }
  // bald head skin is only needed where the face shows or under the front hair (when the bangs swing); where the
  // illustration has hair the front hair does not cover, the back hair must show instead of a bald patch
  let faceAllowed: Float32Array | null = null
  if (hairO && front) {
    const m = new Uint8Array(n)
    const fm = dilate(alphaMask(front, 64), w, h, Math.max(4, Math.round(faceW * 0.04)))
    const hz = dilate(hairO, w, h, 1)
    for (let i = 0; i < n; i++) m[i] = !hz[i] || fm[i] ? 1 : 0
    faceAllowed = smoothAlpha(m, w, h, 1.5, 1.5)
  }
  for (const l of inner.layers) {
    // the hairless build has no hair; a stray hair layer would be a part-map mistake
    // (nor the back of a hairless head, which the builder makes for a character without hair: the bald head is ours)
    if (l.meta.role === 'hairBack' || l.meta.role === 'hairFront' || l.meta.role === 'hairAcc' || l.meta.role === 'extra') continue
    if (l.meta.role === 'face' && faceAllowed) {
      const { x: rx, y: ry } = l.meta.rect
      for (let y = 0; y < l.img.h; y++)
        for (let x = 0; x < l.img.w; x++) {
          const X = x + rx
          const Y = y + ry
          if (X < 0 || Y < 0 || X >= w || Y >= h) continue
          const j = (y * l.img.w + x) * 4 + 3
          l.img.data[j] = Math.round(l.img.data[j] * faceAllowed[Y * w + X])
        }
    }
    if (l.meta.role === 'face' && B) {
      // the head layer keeps only the head: pieces whose middle lies below the chin (a choker, the collar, the neck
      // the part map called "face") are on the drawn body already and would show twice once the head moves
      const lw = l.img.w
      const lh = l.img.h
      const m = new Uint8Array(lw * lh)
      for (let k = 0; k < m.length; k++) m[k] = l.img.data[k * 4 + 3] > 24 ? 1 : 0
      const cc = components(m, lw, lh)
      const drop = new Set(cc.comps.filter((c) => c.cy + l.meta.rect.y > chinY - lowerH * 0.05).map((c) => c.label))
      let dropped = 0
      for (let k = 0; k < m.length; k++) if (drop.has(cc.labels[k])) (l.img.data[k * 4 + 3] = 0), dropped++
      // and nothing of the head layer hangs far below the chin (neck skin joined to the jaw)
      const cut = Math.round(chinY + lowerH * 0.12 - l.meta.rect.y)
      for (let y = Math.max(0, cut); y < lh; y++)
        for (let x = 0; x < lw; x++) {
          const k = y * lw + x
          const fade = Math.min(1, (y - cut) / 4)
          l.img.data[k * 4 + 3] = Math.round(l.img.data[k * 4 + 3] * (1 - fade))
        }
      if (dropped) notes.push('face-trimmed')
    }
    if (l.meta.role === 'body' && B) {
      const bl = bodyLayers(B)
      if (bl.length) {
        out.push(...bl)
        continue
      }
    }
    out.push({ meta: { ...l.meta, id: `${l.meta.role}-${seq++}` }, img: l.img })
  }
  if (front) {
    const m = alphaMask(front)
    const bb = bbox(m, w, h)
    if (bb && count(m) > n * 0.001) {
      hairBottom = Math.max(hairBottom, bb.y + bb.h)
      const s = side(m)
      // bangs and side locks as separate layers, the Live2D way: a few big locks, each swinging from its own root
      // (the hairline over the forehead, the temple for the locks beside the face)
      void s
      const rootAt = (x: number) => {
        const t = Math.min(1, Math.max(0, (Math.abs(x - faceCx) - faceW * 0.25) / (faceW * 0.25)))
        return eyeLine - lowerH * (0.85 - 0.45 * t)
      }
      const sc = locksDrawn ? [] : strandChains(m, w, h, rootAt, Math.max(8, faceW * 0.05), 8)
      if (locksDrawn) {
        // each lock as the image model drew it: side locks hang from the temples, the bangs (drawn last, on top)
        // from the hairline
        for (const lk of [...locksDrawn.filter((l) => l.kind === 'side'), ...locksDrawn.filter((l) => l.kind === 'bangs')]) {
          const lb = bbox(alphaMask(lk.img, 128), w, h)!
          if (lk.kind === 'bangs') {
            const l = make('前髪', 'hairFront', lk.img, 0.3, { clump: { root: { x: faceCx, y: rootAt(faceCx) }, tip: { x: faceCx, y: lb.y + lb.h }, kind: 'bangs' } })
            if (l) out.push(l)
          } else {
            // the root: the middle of the lock's top rows
            const lm = alphaMask(lk.img, 128)
            let sx = 0
            let k = 0
            for (let y = lb.y; y < lb.y + Math.max(4, lb.h * 0.1); y++) for (let x = lb.x; x < lb.x + lb.w; x++) if (lm[y * w + x]) (sx += x), k++
            const ax = k ? sx / k : lb.x + lb.w / 2
            const l = make(lk.side === 'L' ? '横髪（左）' : '横髪（右）', 'hairFront', lk.img, 0.3, {
              side: lk.side,
              clump: { root: { x: ax, y: rootAt(ax) }, tip: { x: ax, y: lb.y + lb.h }, kind: 'side', k: lk.side === 'L' ? 1 : 1.1 }
            })
            if (l) out.push(l)
          }
        }
      } else if (sc.length >= 2) {
        // zones: the bangs grow from the middle of the face, the locks beside it from well outside the cheeks
        const { parts: locks, base } = splitLocks(front, sc, w, h, {
          seed: (x, y) => {
            const d = Math.abs(x - faceCx)
            if (d < faceW * 0.45 && y > eyeLine - lowerH * 0.7 && y < eyeLine - lowerH * 0.1) return 0
            // far out beside the head a lock is a side lock all the way up (a twin tail from its tie), else its top
            // would stay on the base and the swinging lock would show a flat cut there
            if (d > faceW * 0.8 && y > eyeLine - lowerH * (d > faceW * 1.0 ? 1.8 : 0.9)) return x < faceCx ? 1 : 2
            return -1
          },
          sideBaseY: eyeLine + lowerH * 0.35
        })
        const bl = make('前髪（土台）', 'hairFront', base, 0.3, {
          clump: { root: { x: faceCx, y: rootAt(faceCx) }, tip: { x: faceCx, y: bb.y + bb.h }, kind: 'base' }
        })
        if (bl) out.push(bl)
        // side locks first, then the bangs from the outside in (the centre bang ends on top)
        const order = locks.map((p, i) => ({ p, i, d: Math.abs(p.lock.anchorX - faceCx) })).sort((a, b) => b.d - a.d)
        const num = { bangs: 0, side: 0 }
        for (const { p } of order) {
          if (!p.img.data.some((v, k) => k % 4 === 3 && v > 0)) continue
          const kind = p.zone === 0 ? 'bangs' : 'side'
          const no = ++num[kind]
          // side locks hang from the temples; one depth for every front lock (their crown parts are rigid and
          // must not slide against each other)
          const root = kind === 'side' ? { x: p.lock.anchorX, y: rootAt(p.lock.anchorX) } : p.lock.root
          const l = make(kind === 'side' ? `横髪 ${no}` : `前髪 ${no}`, 'hairFront', p.img, 0.3, {
            clump: { root, tip: { x: p.lock.anchorX, y: p.lock.tipY }, kind, k: p.lock.k }
          })
          if (l) out.push(l)
        }
      } else {
        const l = make('前髪', 'hairFront', front, 0.3, {
          clump: { root: { x: faceCx, y: rootAt(faceCx) }, tip: { x: faceCx, y: bb.y + bb.h }, kind: 'bangs' }
        })
        if (l) out.push(l)
      }
    }
  } else notes.push('no-bangs')

  // ---- head wear: rigid pieces fastened to the lock (or the head) they sit on, drawn on top of the hair ----
  {
    if (A) {
      const am = alphaMask(A, 64)
      const cc = components(am, w, h)
      const big = cc.comps.filter((c) => c.area >= (faceW < w * 0.2 ? n * 0.00005 : n * 0.0003))
      const pieceOf = new Int32Array(n).fill(-1)
      for (let i = 0; i < n; i++) {
        const lb = cc.labels[i]
        if (!lb && !A.data[i * 4 + 3]) continue
        // small specks and the soft rim join the nearest big piece
        let best = -1
        let bd = Infinity
        const x = i % w
        const y = (i / w) | 0
        big.forEach((c, k) => {
          if (c.label === lb) (best = k), (bd = -1)
          if (bd < 0) return
          const d = Math.hypot(x - c.cx, y - c.cy)
          if (d < bd) (bd = d), (best = k)
        })
        if (best >= 0 && (bd < 0 || bd < faceW * 0.4)) pieceOf[i] = best
      }
      const hosts = out.filter((l) => l.meta.clump).reverse()
      const face = out.find((l) => l.meta.role === 'face')
      big.forEach((c, k) => {
        const img = makeImg(w, h)
        for (let i = 0; i < n; i++) if (pieceOf[i] === k) img.data.set(A!.data.subarray(i * 4, i * 4 + 4), i * 4)
        // a small piece showing in the illustration (a hairpin) takes the illustration's own colours: too small for a
        // colour curve, and image models redraw small things a shade off (a gold pin coming back orange)
        if (c.area < faceW * faceW * 0.06) {
          // only when it is the same thing in the same place (close colours), not something drawn where there is none
          const pm = alphaMask(img, 128)
          let a = 0
          let dsum = 0
          for (let i = 0; i < n; i++) {
            if (!pm[i]) continue
            a++
            const j = i * 4
            dsum += Math.abs(img.data[j] - O.data[j]) + Math.abs(img.data[j + 1] - O.data[j + 1]) + Math.abs(img.data[j + 2] - O.data[j + 2])
          }
          // (a tiny piece, a few pixels wide, shows the illustration's look exactly: hairpin and the hair around it)
          if (a && (dsum / a < 110 || c.area < faceW * faceW * 0.02)) {
            for (let i = 0; i < n; i++) if (img.data[i * 4 + 3] && O.data[i * 4 + 3] > 200) img.data.set(O.data.subarray(i * 4, i * 4 + 3), i * 4)
            notes.push('acc-own-colour')
          }
        }
        const at = { x: Math.round(c.cx), y: Math.round(c.cy) }
        // fastened to the topmost hair lock under its centre (else the nearest lock, else the head)
        const covers = (l: BuiltLayer) => {
          const r = l.meta.rect
          const lx = at.x - r.x
          const ly = at.y - r.y
          return lx >= 0 && ly >= 0 && lx < l.img.w && ly < l.img.h && l.img.data[(ly * l.img.w + lx) * 4 + 3] > 128
        }
        // else the lock the piece overlaps most around its edge (a ribbon ties the twin tail beside it, even when its
        // centre lies over the bangs' neighbourhood)
        const ring = dilate(alphaMask(img, 64), w, h, Math.max(4, Math.round(faceW * 0.03)))
        const overlap = (l: BuiltLayer) => {
          const r = l.meta.rect
          let k = 0
          for (let y = Math.max(0, c.y0 - 12); y <= Math.min(h - 1, c.y1 + 12); y++)
            for (let x = Math.max(0, c.x0 - 12); x <= Math.min(w - 1, c.x1 + 12); x++) {
              if (!ring[y * w + x]) continue
              const lx = x - r.x
              const ly = y - r.y
              if (lx >= 0 && ly >= 0 && lx < l.img.w && ly < l.img.h && l.img.data[(ly * l.img.w + lx) * 4 + 3] > 128) k++
            }
          return k
        }
        // hats and animal ears stand up past the top of the hair: they belong to the head, not to a swinging lock
        const fTop = (() => {
          const fl = out.filter((l) => l.meta.role === 'hairFront')
          return fl.length ? Math.min(...fl.map((l) => l.meta.rect.y)) : Infinity
        })()
        const onHead = c.y0 < fTop - faceW * 0.02
        let host = onHead ? undefined : hosts.find((l) => l.meta.clump!.kind !== 'base' && covers(l))
        if (!host && !onHead) {
          // the back hair lies under every piece on the head: a front lock wins once it holds a fair share
          const best = (kinds: string[]) =>
            hosts
              .filter((l) => kinds.includes(l.meta.clump!.kind))
              .map((l) => [l, overlap(l)] as const)
              .sort((a, b) => b[1] - a[1])[0]
          const fb = best(['side'])
          const gb = best(['bangs'])
          const bb = best(['back'])
          if (fb && fb[1] > 20 && fb[1] >= (bb?.[1] ?? 0) * 0.35) host = fb[0]
          // a tie sitting on a lock of the bangs group (a ponytail drawn with the front hair) goes with it when that
          // lock lies under most of it
          else if (gb && gb[1] > 20 && gb[1] >= (bb?.[1] ?? 0) * 0.6) host = gb[0]
        }
        if (!onHead) host ??= hosts.find(covers)
        if (!host && !onHead && hosts.length)
          host = hosts.reduce((a, l) => (Math.hypot(l.meta.clump!.root.x - at.x, l.meta.clump!.root.y - at.y) < Math.hypot(a.meta.clump!.root.x - at.x, a.meta.clump!.root.y - at.y) ? l : a))
        // a tie on a side lock (the ribbon of a twin tail) is where that lock really hangs from: it swings from
        // below the tie, so its top never slides out from under the ribbon and shows its cut edge
        const hc = host?.meta.clump
        if (hc && hc.kind === 'side' && c.y1 > hc.root.y && c.y1 < hc.root.y + (hc.tip.y - hc.root.y) * 0.45) {
          hc.root = { x: Math.round((c.x0 + c.x1) / 2), y: c.y1 }
          notes.push('tie-root')
        }
        const to = host?.meta.id ?? face?.meta.id
        const l = make(`髪飾り ${k + 1}`, 'hairAcc', img, 0.3, to ? { pin: { to, at } } : {})
        if (l) out.push(l)
      })
      if (big.length) notes.push(`acc:${big.length}`)
    }
  }

  const hairLen = Math.max(lowerH, hairBottom - eyeLine)
  const lenRatio = hairLen / h
  rig.hair.amount = lenRatio > 0.5 ? 1 : lenRatio > 0.25 ? 0.8 : 0.55

  // labels keep the hairless build's parts (expressions added later are drawn on the hairless image too);
  // hair only fills what was background there
  const labels = inner.labels.slice()
  for (const H of [back, front]) {
    if (!H) continue
    for (let i = 0; i < n; i++) if (H.data[i * 4 + 3] >= 128 && labels[i] === L.none) labels[i] = L.hair
  }
  // ---- guides for parts that failed: where they are, from the whole drawings that worked ----
  const guides: Record<string, Uint8Array> = {}
  if (complete && F) {
    const fm = alphaMask(F, 128)
    const sideM = (sd: 'L' | 'R') => {
      const m = new Uint8Array(n)
      const y0 = Math.round(eyeLine - lowerH * 0.3)
      for (let i = y0 * w; i < n; i++) {
        const x = i % w
        if (fm[i] && (sd === 'L' ? x < faceCx - faceW * 0.42 : x > faceCx + faceW * 0.42)) m[i] = 1
      }
      return count(m) > n * 0.002 ? m : null
    }
    const sl = sideM('L')
    const sr = sideM('R')
    if (!lockOk.sideL && sl) guides.hairSideL = sl
    if (!lockOk.sideR && sr) guides.hairSideR = sr
    if (!lockOk.bangs) {
      const m = fm.slice()
      for (const sm of [sl, sr]) if (sm) for (let i = 0; i < n; i++) if (sm[i]) m[i] = 0
      guides.hairBangs = m
    }
  }
  // both arms drawn well, but the upper body came with its arms: their place, to be filled in on the upper body

  // one arm drawn well (and carried by the upper body too), the other failed: the good one mirrored about the body's
  // middle marks where the other is, for drawing it again
  if (complete && B && armsInUpperM.length === 1) {
    const good = armsInUpperM[0]
    const bm = dilate(alphaMask(B, 128), w, h, 3)
    const cx = rig.hip.x
    const m = new Uint8Array(n)
    for (let i = 0; i < n; i++) {
      if (!good[i]) continue
      const x = Math.round(2 * cx - (i % w))
      if (x < 0 || x >= w) continue
      const j = ((i / w) | 0) * w + x
      if (bm[j]) m[j] = 1
    }
    const gb = bbox(good, w, h)
    const sd = gb && gb.x + gb.w / 2 < cx ? 'R' : 'L'
    if (!armOk[sd] && count(m) > n * 0.003) {
      guides[`arm${sd}`] = dilate(m, w, h, 2)
      // the other arm is filled in too (where it is marked by the mirror image): it is then taken from the whole body
      // drawing, where it lies on top of everything
      const both = dilate(m, w, h, Math.max(3, Math.round(w * 0.004)))
      for (let i = 0; i < n; i++) if (good[i]) both[i] = 1
      armsInUpperM.push(both)
    }
  }
  if (complete && armsInUpperM.length === 2) {
    const m = new Uint8Array(n)
    for (const a of armsInUpperM) for (let i = 0; i < n; i++) if (a[i]) m[i] = 1
    guides.torsoFill = dilate(m, w, h, Math.max(4, Math.round(w * 0.007)))
  }
  if (complete && B && Ukept && !armsInUpper) {
    // arms: the regular body where the armless upper body has nothing, on each side
    const bm = alphaMask(B, 128)
    const um = dilate(alphaMask(Ukept, 128), w, h, 2)
    const d = new Uint8Array(n)
    for (let i = 0; i < n; i++) d[i] = bm[i] && !um[i] && i / w > chinY ? 1 : 0
    const r = Math.max(2, Math.round(faceW * 0.02))
    const op = dilate(erode(d, w, h, r), w, h, r + 2)
    for (const sd of ['L', 'R'] as const) {
      if (armOk[sd]) continue
      const m = new Uint8Array(n)
      for (let i = 0; i < n; i++) if (op[i] && bm[i] && ((i % w) < faceCx) === (sd === 'L')) m[i] = 1
      if (count(m) > n * 0.004) guides[`arm${sd}`] = m
    }
  }
  // the back hair, when it failed: where it shows in the illustration (its hair outside the front hair)
  // (little of it showing = short back hair: then it is the back of the head, above the chin)
  const visBack = (() => {
    if (!hairO) return null
    const vis = sub(hairO, front ? dilate(alphaMask(front, 128), w, h, 3) : new Uint8Array(n))
    if (count(vis) > n * 0.003) return vis
    const head = new Uint8Array(n)
    for (let i = 0; i < Math.min(n, Math.round(chinY) * w); i++) head[i] = hairO[i]
    return head
  })()
  // (a marked picture did not help for the back hair: image models then return the marked picture itself)
  void backBad
  // how long the hair of the illustration is (the hair showing outside the front locks), told to the image model
  // when the back hair is drawn again
  if (hairO) {
    // (the whole hair of the illustration: long locks drawn with the front hair usually have long back hair behind them)
    const bb = bbox(hairO, w, h)
    if (bb) {
      const r = (bb.y + bb.h - chinY) / lowerH
      // on a chibi the body is short: measured against the figure below the chin instead
      const f = (bb.y + bb.h - chinY) / Math.max(1, figBot - chinY)
      const len = sd
        ? f < 0.05 ? 'jaw' : f < 0.18 ? 'neck' : f < 0.4 ? 'chest' : f < 0.65 ? 'waist' : 'long'
        : r < 0.5 ? 'jaw' : r < 1.6 ? 'neck' : r < 3.5 ? 'chest' : r < 6 ? 'waist' : 'long'
      notes.push(`hint:back:${len}`)
    }
  }
  progress('done', 1)
  return { width: w, height: h, layers: out, rig, labels, character: composite(w, h, out), notes, guides }
}

/** The hairless image is the source for expressions added later (they must match the face layer). */
export function partsSource(input: PartsInput): Img {
  return registerPart(input.original, input.nohair, input.key, flatten(input.original, WHITE))
}
