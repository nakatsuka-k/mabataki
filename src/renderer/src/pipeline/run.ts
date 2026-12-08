// Orchestrates one "illustration -> model" run: preprocessing, AI calls (through the main process), and the worker build.
import type { MbLayer, MbModel, RigConfig } from '../engine/types'
import type { Analysis } from './build'
import type { WorkerRequest } from './worker'
import { exprLabel } from './expressions'

export type StepId =
  'prepare' | 'analyze' | 'nohair' | 'hairParts' | 'partmap' | 'eyesClosed' | 'eyesEmpty' | 'mouthOpen' | 'mouthHalf' | 'expressions' | 'build' | 'save'
export type StepState = 'idle' | 'running' | 'done' | 'skipped' | 'error'

export interface RunOptions {
  name?: string
  useAnalysis: boolean
  useImageAI: boolean
  /** Draw hairless face, front hair, back hair and body as separate parts instead of cutting them out. */
  parts: boolean
  mouthHalf: boolean
  expressions: string[]
}

export interface RunCallbacks {
  step: (id: StepId, state: StepState, detail?: string) => void
  preview?: (kind: string, url: string) => void
  progress?: (p: number) => void
}

export interface BuiltModel {
  model: MbModel
  files: Record<string, Blob>
  notes: string[]
}

const ASPECTS: [string, number][] = [
  ['1:1', 1],
  ['2:3', 2 / 3],
  ['3:2', 3 / 2],
  ['3:4', 3 / 4],
  ['4:3', 4 / 3],
  ['4:5', 4 / 5],
  ['5:4', 5 / 4],
  ['9:16', 9 / 16],
  ['16:9', 16 / 9]
]

export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7)

export async function blobToB64(b: Blob) {
  const buf = new Uint8Array(await b.arrayBuffer())
  let s = ''
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000))
  return btoa(s)
}

export function b64ToBlob(b64: string, mime: string) {
  const bin = atob(b64)
  const u = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i)
  return new Blob([u], { type: mime })
}

/**
 * Normalises the input: trims empty transparent margins, pads to the nearest aspect ratio the image model supports
 * (so its output can be overlaid pixel-for-pixel), and limits the working size.
 */
export async function prepare(file: Blob) {
  const bmp = await createImageBitmap(file)
  let sx = 0
  let sy = 0
  let sw = bmp.width
  let sh = bmp.height
  let hasAlpha = false
  // trim transparent margins
  {
    const c = new OffscreenCanvas(bmp.width, bmp.height)
    const ctx = c.getContext('2d', { willReadFrequently: true })!
    ctx.drawImage(bmp, 0, 0)
    const d = ctx.getImageData(0, 0, bmp.width, bmp.height).data
    let x0 = bmp.width
    let y0 = bmp.height
    let x1 = -1
    let y1 = -1
    let transparent = 0
    for (let y = 0; y < bmp.height; y += 2)
      for (let x = 0; x < bmp.width; x += 2) {
        const a = d[(y * bmp.width + x) * 4 + 3]
        if (a < 250) transparent++
        if (a > 8) {
          if (x < x0) x0 = x
          if (x > x1) x1 = x
          if (y < y0) y0 = y
          if (y > y1) y1 = y
        }
      }
    hasAlpha = transparent > 100
    if (hasAlpha && x1 > x0) {
      const pad = Math.round(Math.max(x1 - x0, y1 - y0) * 0.04)
      sx = Math.max(0, x0 - pad)
      sy = Math.max(0, y0 - pad)
      sw = Math.min(bmp.width, x1 + pad) - sx
      sh = Math.min(bmp.height, y1 + pad) - sy
    }
  }
  const ratio = sw / sh
  const [aspect, ar] = ASPECTS.reduce((best, a) => (Math.abs(Math.log(a[1] / ratio)) < Math.abs(Math.log(best[1] / ratio)) ? a : best))
  // canvas with that exact aspect containing the image
  let cw = sw
  let ch = sh
  if (ar > ratio) cw = Math.round(sh * ar)
  else ch = Math.round(sw / ar)
  const maxSide = 1408
  const scale = Math.min(1, maxSide / Math.max(cw, ch))
  const W = Math.round(cw * scale)
  const H = Math.round(ch * scale)
  const ox = Math.round(((cw - sw) / 2) * scale)
  const oy = Math.round((ch - sh) * scale) // keep the character standing on the bottom edge
  const work = new OffscreenCanvas(W, H)
  const wctx = work.getContext('2d')!
  wctx.imageSmoothingQuality = 'high'
  wctx.drawImage(bmp, sx, sy, sw, sh, ox, oy, Math.round(sw * scale), Math.round(sh * scale))
  // flattened copy for the AI (transparent areas -> white; padding filled with the edge colour)
  const flat = new OffscreenCanvas(W, H)
  const fctx = flat.getContext('2d', { willReadFrequently: true })!
  fctx.fillStyle = '#ffffff'
  fctx.fillRect(0, 0, W, H)
  fctx.drawImage(work, 0, 0)
  if (ox > 0 || oy > 0) {
    // sample the top-left corner of the drawn image for padding colour
    const px = fctx.getImageData(Math.min(W - 1, ox + 2), Math.min(H - 1, oy + 2), 1, 1).data
    fctx.fillStyle = `rgb(${px[0]},${px[1]},${px[2]})`
    if (ox > 0) {
      fctx.fillRect(0, 0, ox, H)
      fctx.fillRect(W - ox - 1, 0, ox + 1, H)
    }
    if (oy > 0) fctx.fillRect(0, 0, W, oy)
  }
  // backdrop colour for drawn parts: green, unless the character itself wears a lot of green
  let greenish = 0
  let magentaish = 0
  {
    const d = fctx.getImageData(0, 0, W, H).data
    for (let i = 0; i < d.length; i += 4 * 5) {
      if (d[i + 1] - Math.max(d[i], d[i + 2]) > 50) greenish++
      if (Math.min(d[i], d[i + 2]) - d[i + 1] > 50) magentaish++
    }
  }
  const key: 'green' | 'magenta' = greenish > (W * H) / 5 / 150 && magentaish < greenish ? 'magenta' : 'green'
  const aiBlob = await flat.convertToBlob({ type: 'image/png' })
  const original = hasAlpha ? await work.convertToBlob({ type: 'image/png' }) : aiBlob
  bmp.close()
  return { original, aiBlob, width: W, height: H, aspect, key }
}

function runWorker<T>(req: WorkerRequest, onProgress?: (stage: string, p: number) => void): Promise<T> {
  const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
  return new Promise((resolve, reject) => {
    w.onmessage = (e) => {
      const m = e.data
      if (m.type === 'progress') onProgress?.(m.stage, m.p)
      else if (m.type === 'done') {
        resolve(m.result)
        w.terminate()
      } else if (m.type === 'error') {
        reject(new Error(m.message))
        w.terminate()
      }
    }
    w.onerror = (e) => {
      reject(new Error(e.message))
      w.terminate()
    }
    w.postMessage(req)
  })
}

async function withRetry<T>(fn: () => Promise<T>, tries = 2): Promise<T> {
  let last: unknown
  for (let i = 0; i < tries; i++) {
    try {
      return await fn()
    } catch (e) {
      last = e
      if (/APIキー|key/i.test((e as Error).message)) break
      await new Promise((r) => setTimeout(r, 1200))
    }
  }
  throw last
}

export async function runPipeline(file: Blob, opts: RunOptions, cb: RunCallbacks): Promise<BuiltModel> {
  const mb = window.mb
  cb.step('prepare', 'running')
  const prep = await prepare(file)
  cb.preview?.('original', URL.createObjectURL(prep.original))
  cb.step('prepare', 'done', `${prep.width}×${prep.height}`)
  const aiB64 = await blobToB64(prep.aiBlob)

  const tasks: Promise<unknown>[] = []
  let analysis: Analysis | undefined
  if (opts.useAnalysis) {
    cb.step('analyze', 'running')
    tasks.push(
      withRetry(() => mb.ai.analyze(aiB64, 'image/png'))
        .then((a: Analysis & { warning?: string }) => {
          analysis = a
          cb.step('analyze', 'done', a.warning || a.name || '')
        })
        .catch((e: Error) => cb.step('analyze', 'error', e.message))
    )
  } else cb.step('analyze', 'skipped')

  const variants: Record<string, Blob> = {}
  const parts: Record<string, Blob> = {}
  const exprBlobs: { name: string; blob: Blob }[] = []
  // drawn parts: the hairless character first, everything else is drawn from it
  let editSrc = aiB64
  // the illustration's part map first: a character with no hair at all (an animal mascot, a robot) is not drawn
  // "without hair" (the image model shaves it bald and invents a wig); it is built from the illustration itself
  let pmFirst: Blob | null = null
  let hairless = false
  if (opts.useImageAI && opts.parts) {
    try {
      const r = await withRetry(() => mb.ai.edit(aiB64, 'image/png', 'partmap', undefined, prep.aspect))
      pmFirst = b64ToBlob(r.data, r.mime)
      hairless = (await hairShare(pmFirst)) < 0.01
    } catch {}
  }
  if (opts.useImageAI && opts.parts && hairless) {
    cb.step('nohair', 'skipped', '髪のないキャラなので元の絵から作ります')
    cb.step('hairParts', 'skipped')
  } else if (opts.useImageAI && opts.parts) {
    cb.step('nohair', 'running')
    try {
      const r = await withRetry(() => mb.ai.edit(aiB64, 'image/png', 'part:nohair', prep.key, prep.aspect))
      parts.nohair = b64ToBlob(r.data, r.mime)
      editSrc = await blobToB64(parts.nohair)
      cb.preview?.('nohair', URL.createObjectURL(parts.nohair))
      cb.step('nohair', 'done')
    } catch (e) {
      cb.step('nohair', 'error', `${(e as Error).message}（元の絵から切り分けます）`)
      cb.step('hairParts', 'skipped')
    }
  } else {
    cb.step('nohair', 'skipped')
    cb.step('hairParts', 'skipped')
  }
  const usingParts = !!parts.nohair

  const imageJobs: { id: StepId; kind: string; expr?: string; src: string; extra?: string[] }[] = []
  if (usingParts) {
    imageJobs.push(
      // every layer is its own complete drawing: bangs, each side lock, the back hair, the upper and the lower body,
      // each arm (nothing is cut out of another part afterwards)
      { id: 'hairParts', kind: 'part:hairBangs', expr: prep.key, src: aiB64 },
      { id: 'hairParts', kind: 'part:hairSideL', expr: prep.key, src: aiB64 },
      { id: 'hairParts', kind: 'part:hairSideR', expr: prep.key, src: aiB64 },
      { id: 'hairParts', kind: 'part:hairBack', expr: prep.key, src: aiB64, extra: [editSrc] },
      { id: 'hairParts', kind: 'part:upperBody', expr: prep.key, src: editSrc },
      { id: 'hairParts', kind: 'part:lowerBody', expr: prep.key, src: editSrc },
      { id: 'hairParts', kind: 'part:neck', expr: prep.key, src: editSrc },
      { id: 'hairParts', kind: 'part:armL', expr: prep.key, src: editSrc },
      { id: 'hairParts', kind: 'part:armR', expr: prep.key, src: editSrc },
      // the front hair and the body as one piece each: the fallback when the pieces above do not fit together
      { id: 'hairParts', kind: 'part:hairFront', expr: prep.key, src: aiB64, extra: [editSrc] },
      { id: 'hairParts', kind: 'part:body', expr: prep.key, src: editSrc },
      // head wear on its own: asked as an edit of the illustration (keep it, paint the rest)
      { id: 'hairParts', kind: 'part:accessories', expr: prep.key, src: aiB64 },
      // wings and tail on their own (an empty picture when the character has none)
      { id: 'hairParts', kind: 'part:wingsTail', expr: prep.key, src: aiB64 },
    )
    // where the illustration really has hair (drawn hair is kept inside it): drawn above already
    if (pmFirst) parts.partmapOrig = pmFirst
    else imageJobs.push({ id: 'hairParts', kind: 'partmapOrig', src: aiB64 })
  }
  if (opts.useImageAI) {
    imageJobs.push(
      ...(hairless && pmFirst ? [] : [{ id: 'partmap' as StepId, kind: 'partmap', src: editSrc }]),
      { id: 'eyesClosed', kind: 'eyesClosed', src: editSrc },
      { id: 'eyesEmpty', kind: 'eyesEmpty', src: editSrc },
      { id: 'mouthOpen', kind: 'mouthOpen', src: editSrc }
    )
    if (opts.mouthHalf) imageJobs.push({ id: 'mouthHalf', kind: 'mouthHalf', src: editSrc })
    for (const e of opts.expressions) imageJobs.push({ id: 'expressions', kind: 'expression', expr: e, src: editSrc })
  } else {
    for (const s of ['partmap', 'eyesClosed', 'eyesEmpty', 'mouthOpen', 'mouthHalf', 'expressions'] as StepId[]) cb.step(s, 'skipped')
  }
  if (!opts.mouthHalf && opts.useImageAI) cb.step('mouthHalf', 'skipped')
  if (!opts.expressions.length && opts.useImageAI) cb.step('expressions', 'skipped')

  // run up to 4 image edits at once
  const counters: Partial<Record<StepId, { done: number; total: number }>> = {}
  for (const j of imageJobs) {
    const c = (counters[j.id] ??= { done: 0, total: 0 })
    c.total++
  }
  // the back hair is asked with the illustration's hair length (image models like to make it long): it waits for the
  // illustration's part map, which goes first
  imageJobs.sort((a, b) => (a.kind === 'partmapOrig' ? -1 : b.kind === 'partmapOrig' ? 1 : 0))
  let pmReady: (b: Blob | null) => void = () => {}
  const pmBlob = new Promise<Blob | null>((r) => (pmReady = r))
  if (pmFirst) pmReady(pmFirst)
  else if (!imageJobs.some((j) => j.kind === 'partmapOrig')) pmReady(null)
  if (hairless && pmFirst) variants.partmap = pmFirst
  const headCrop = pmFirst && !hairless ? await headBox(pmFirst, prep.width, prep.height) : null
  const queue = [...imageJobs]
  const worker = async () => {
    while (queue.length) {
      const job = queue.shift()!
      if (job.kind === 'part:hairBack') {
        const len = await hairLength(await pmBlob)
        if (len) job.kind = `part:hairBack?len=${len}`
      }
      const c = counters[job.id]!
      if (c.done === 0) cb.step(job.id, 'running', c.total > 1 ? `0/${c.total}` : job.id === 'expressions' ? job.expr : undefined)
      try {
        // a small head (a full figure): hair and head wear are drawn from a picture of the head alone and put back,
        // else the image model blows the hair up to fill the picture (blurry when shrunk back, stray copies of the head)
        const crop = headCrop && HEAD_PARTS.has(job.kind.split('?')[0]) ? headCrop : null
        const src = crop ? await cropB64(job.src, crop, prep.width, prep.height) : job.src
        const extra = crop && job.extra ? await Promise.all(job.extra.map((e) => cropB64(e, crop, prep.width, prep.height))) : job.extra
        const r = await withRetry(() => mb.ai.edit(src, 'image/png', job.kind === 'partmapOrig' ? 'partmap' : job.kind === 'part:hairFrontAlt' ? 'part:hairFrontKeep' : job.kind, job.expr, prep.aspect, extra))
        const blob = crop ? await uncrop(b64ToBlob(r.data, r.mime), crop, prep.width, prep.height, prep.key) : b64ToBlob(r.data, r.mime)
        if (job.id === 'expressions') exprBlobs.push({ name: job.expr!, blob })
        else if (job.kind.startsWith('part:')) parts[job.kind.slice(5).split('?')[0]] = blob
        else if (job.kind === 'partmapOrig') (parts.partmapOrig = blob), pmReady(blob)
        else variants[job.kind] = blob
        c.done++
        cb.step(job.id, c.done === c.total ? 'done' : 'running', c.total > 1 ? `${c.done}/${c.total}` : undefined)
        cb.preview?.(job.kind.startsWith('part:') ? job.kind.slice(5).split('?')[0] : job.kind, URL.createObjectURL(blob))
      } catch (e) {
        if (job.kind === 'partmapOrig') pmReady(null)
        cb.step(job.id, 'error', (e as Error).message)
      }
    }
  }
  tasks.push(...[0, 1, 2, 3].map(worker))
  await Promise.all(tasks)

  cb.step('build', 'running')
  const gen = (P: Record<string, Blob>): Gen => ({
    key: prep.key,
    aspect: prep.aspect,
    analysis,
    blobs: { ai: prep.aiBlob, original: prep.original, ...variants, ...(usingParts ? P : {}) },
    expressions: exprBlobs
  })
  const build = (P: Record<string, Blob>) => buildGen(gen(P), cb.progress)
  let res = await build(parts)
  // a drawn part that lies mostly outside where the illustration has it (invented hair, a gap over the crown)
  // is drawn once more; each part keeps whichever drawing fits better
  if (usingParts) {
    // whole drawings must also lie almost entirely where the illustration has them (they are not trimmed)
    const quality = (nt: string[]) => {
      const q = partQuality(nt)
      for (const x of nt.filter((y) => y.startsWith('qw:'))) {
        const [, k, v] = x.split(':')
        if (Number(v) < 0.93) q[k] = Math.min(q[k] ?? 1, Number(v) - 0.2)
      }
      return q
    }
    const NAMES: Record<string, string> = { front: 'hairFront', back: 'hairBack', body: 'body', acc: 'accessories', arms: 'bodyNoArms', bangs: 'hairBangs', sideL: 'hairSideL', sideR: 'hairSideR', upper: 'upperBody', lower: 'lowerBody', neck: 'neck', armL: 'armL', armR: 'armR' }
    const label: Record<string, string> = { front: '前髪', back: '後ろ髪', body: '体', acc: '頭の飾り', arms: '腕なしの体', bangs: '前髪', sideL: '左の横髪', sideR: '右の横髪', upper: '上半身', lower: '下半身', neck: '首', armL: '左腕', armR: '右腕' }
    // up to two rounds: image models now and then draw a whole different picture for a part
    for (let round = 0; round < 2; round++) {
      const q1 = quality(res.notes)
      // parts with a guide (a piece that is missing although the whole drawing shows where it is) are drawn again too
      for (const kind of Object.keys(res.guides ?? {})) {
        const k = Object.keys(NAMES).find((x) => NAMES[x] === kind)
        if (k && !(q1[k] < 0.8)) q1[k] = 0
      }
      const bad = Object.keys(q1).filter((k) => NAMES[k] && q1[k] < 0.8)
      if (!bad.length) break
      cb.step('hairParts', 'running', `${bad.map((k) => label[k]).join('・')}を描き直し`)
      const redo: Record<string, Blob> = {}
      const kinds = bad.flatMap((k) => (k === 'front' ? ['hairFront', 'hairFrontAlt'] : [NAMES[k]]))
      await Promise.all(
        kinds.map(async (kind) => {
          try {
            const len = res.notes.find((x) => x.startsWith('hint:back:'))?.split(':')[2]
            redo[kind] = await drawPart(gen(parts), kind, { guide: res.guides?.[kind], len, crop: headCrop })
          } catch {}
        })
      )
      if (Object.keys(redo).length) {
        cb.step('build', 'running', '描き直した部品で組み直し')
        const res2 = await build({ ...parts, ...redo })
        const q2 = quality(res2.notes)
        let reverted = false
        for (const k of bad) {
          const ks = k === 'front' ? ['hairFront', 'hairFrontAlt'] : [NAMES[k]]
          if (!ks.some((kind) => redo[kind])) continue
          if ((q2[k] ?? 0) >= q1[k]) {
            for (const kind of ks) if (redo[kind]) parts[kind] = redo[kind]
          } else reverted = true
        }
        res = reverted ? await build(parts) : res2
      }
      cb.step('hairParts', 'done', `${bad.map((k) => label[k]).join('・')}を描き直しました`)
    }
  }
  // the upper body came back with its arms although both arms were drawn on their own: their place is painted over
  // in a flat colour and filled in with the clothes behind them; kept when it gives the arms their own layers
  if (usingParts && res.guides?.torsoFill && parts.upperBody) {
    cb.step('build', 'running', '腕の後ろの服を描き足し')
    try {
      const marked = await markArea(parts.upperBody, res.guides.torsoFill, prep.key)
      const r = await withRetry(() => mb.ai.edit(marked, 'image/png', 'part:torsoFill', prep.key, prep.aspect))
      const filled = b64ToBlob(r.data, r.mime)
      const res2 = await build({ ...parts, upperBody: filled })
      const armsN = (x: BuildOut) => x.layers.filter((l) => l.meta.role === 'arm').length
      if (armsN(res2) > armsN(res)) {
        parts.upperBody = filled
        res = res2
      }
    } catch {}
  }
  cb.step('build', 'done', `${res.layers.length} レイヤー`)

  // source.png is what later expressions are drawn from: with drawn parts that is the hairless character
  const built = layersFrom(res)
  const files: Record<string, Blob> = { 'source.png': res.source ?? prep.original, 'labels.png': res.labels, 'thumb.png': res.thumbnail, ...built.files }
  if (res.source) files['original.png'] = prep.original
  // the drawn parts stay with the model, so single parts can be redrawn later (パーツ → AIが描いたパーツ)
  if (usingParts) Object.assign(files, genFiles({ ...gen(parts), q: partQuality(res.notes), pick: frontPick(res.notes) }))
  const { layers, images } = built
  const now = Date.now()
  const model: MbModel = {
    format: 'mabataki',
    version: 1,
    name: opts.name || analysis?.name || 'あたらしいモデル',
    width: res.width,
    height: res.height,
    layers,
    // (a hairless character built from the illustration still moves its body as rigid parts, never bent)
    rig: hairless ? { ...res.rig, rigid: true } : res.rig,
    expressions: exprBlobs.map((e, i) => ({ name: exprLabel(e.name), key: String(i + 1) })),
    images,
    createdAt: now,
    updatedAt: now
  }
  return { model, files, notes: res.notes }
}

export async function runExpression(model: MbModel, source: Blob, labels: Blob, name: string) {
  const prepB64 = await blobToB64(source)
  // AI sees the flattened source (white behind transparency)
  const bmp = await createImageBitmap(source)
  const c = new OffscreenCanvas(bmp.width, bmp.height)
  const ctx = c.getContext('2d')!
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, c.width, c.height)
  ctx.drawImage(bmp, 0, 0)
  const flat = await blobToB64(await c.convertToBlob({ type: 'image/png' }))
  void prepB64
  const ratio = bmp.width / bmp.height
  const aspect = ASPECTS.reduce((best, a) => (Math.abs(Math.log(a[1] / ratio)) < Math.abs(Math.log(best[1] / ratio)) ? a : best))[0]
  const r = await window.mb.ai.edit(flat, 'image/png', 'expression', name, aspect)
  const variant = b64ToBlob(r.data, r.mime)
  const id = `expression-${uid()}`
  // eye / mouth boxes of the model, so the new expression splits into eyes, mouth and the rest like built ones
  const eyes = (['L', 'R'] as const).map((s) => model.layers.find((l) => l.role === 'eye' && l.side === s)?.rect).filter((r): r is NonNullable<typeof r> => !!r)
  const mouth = model.layers.find((l) => l.role === 'mouth')?.rect
  const zones = eyes.length === 2 ? { eyes, mouth } : undefined
  return runWorker<{ meta: Omit<MbLayer, 'image'>; png: Blob }[]>({ type: 'expression', original: source, labels, rig: model.rig, variant, name, id, zones })
}

/* ------------------------------------------------------------------ drawn parts, kept with the model */

/** Everything a build needs, as drawn by the image model; saved in the model folder under gen/. */
export interface Gen {
  key: 'green' | 'magenta'
  aspect: string
  analysis?: Analysis
  /** ai (flattened illustration sent to the model), original, nohair, hairFront, hairBack, body, accessories,
   *  partmapOrig, partmap, eyesClosed, eyesEmpty, mouthOpen, mouthHalf */
  blobs: Record<string, Blob>
  expressions: { name: string; blob: Blob }[]
  /** part quality from the last build (share of the part lying where the illustration has it) */
  q?: Record<string, number>
  /** which front hair candidate the last build used ('draw' | 'keep') */
  pick?: string
}

/** Parts the user can have redrawn one by one (each is drawn from the illustration and the hairless image only). */
export const REDRAWABLE: { kind: string; label: string; q: string }[] = [
  { kind: 'hairFront', label: '前髪・横髪', q: 'front' },
  { kind: 'hairBack', label: '後ろ髪', q: 'back' },
  { kind: 'body', label: '首から下', q: 'body' },
  { kind: 'hairBangs', label: '前髪', q: 'bangs' },
  { kind: 'hairSideL', label: '左の横髪', q: 'sideL' },
  { kind: 'hairSideR', label: '右の横髪', q: 'sideR' },
  { kind: 'upperBody', label: '上半身', q: 'upper' },
  { kind: 'lowerBody', label: '下半身', q: 'lower' },
  { kind: 'armL', label: '左腕', q: 'armL' },
  { kind: 'armR', label: '右腕', q: 'armR' },
  { kind: 'accessories', label: '頭の飾り', q: 'acc' }
]

type BuildOut = {
  width: number
  height: number
  rig: RigConfig
  notes: string[]
  layers: { meta: Omit<MbLayer, 'image'>; png: Blob }[]
  labels: Blob
  thumbnail: Blob
  source?: Blob
  guides?: Record<string, Blob>
}

export function buildGen(g: Gen, onProgress?: (p: number) => void) {
  const B = g.blobs
  return runWorker<BuildOut>(
    {
      type: 'build',
      original: B.original,
      partmap: B.partmap,
      eyesClosed: B.eyesClosed,
      mouthOpen: B.mouthOpen,
      mouthHalf: B.mouthHalf,
      eyesEmpty: B.eyesEmpty,
      expressions: g.expressions,
      analysis: g.analysis,
      parts: B.nohair
        ? { key: g.key, nohair: B.nohair, hairFront: B.hairFront, hairBack: B.hairBack, body: B.body, bodyNoArms: B.bodyNoArms, hairBangs: B.hairBangs, hairSideL: B.hairSideL, hairSideR: B.hairSideR, upperBody: B.upperBody, lowerBody: B.lowerBody, neck: B.neck, wingsTail: B.wingsTail, armL: B.armL, armR: B.armR, partmapOrig: B.partmapOrig, accessories: B.accessories, hairFrontAlt: B.hairFrontAlt }
        : undefined
    },
    (_s, p) => onProgress?.(p)
  )
}

export const frontPick = (notes: string[]) => notes.find((x) => x.startsWith('pick:front:'))?.split(':')[2]

export const partQuality = (notes: string[]) =>
  Object.fromEntries(notes.filter((x) => x.startsWith('q:')).map((x) => [x.split(':')[1], Number(x.split(':')[2])]))

// (the back hair too: the box is only used when the head, hair included, is small in the picture)
const HEAD_PARTS = new Set(['part:hairBangs', 'part:hairSideL', 'part:hairSideR', 'part:hairFront', 'part:hairBack', 'part:accessories'])
type Box = { x: number; y: number; w: number; h: number }

/** Around the hair, face and head wear, in the picture's own aspect; null when the head is big in the picture anyway. */
async function headBox(pm: Blob, W: number, H: number): Promise<Box | null> {
  const bmp = await createImageBitmap(pm)
  const c = new OffscreenCanvas(W, H)
  const x = c.getContext('2d', { willReadFrequently: true })!
  x.drawImage(bmp, 0, 0, W, H)
  bmp.close()
  const d = x.getImageData(0, 0, W, H).data
  let x0 = W
  let y0 = H
  let x1 = -1
  let y1 = -1
  for (let y = 0; y < H; y += 2)
    for (let xx = 0; xx < W; xx += 2) {
      const j = (y * W + xx) * 4
      const [r, g, b] = [d[j], d[j + 1], d[j + 2]]
      const hair = r > 180 && b > 180 && g < 90
      const face = g > 180 && r < 90 && b < 90
      const acc = r > 100 && r < 170 && b > 180 && g < 60
      if (!(hair || face || acc)) continue
      if (xx < x0) x0 = xx
      if (xx > x1) x1 = xx
      if (y < y0) y0 = y
      if (y > y1) y1 = y
    }
  if (x1 < 0) return null
  let bw = (x1 - x0) * 1.24
  let bh = (y1 - y0) * 1.24
  const ar = W / H
  if (bw / bh > ar) bh = bw / ar
  else bw = bh * ar
  bw = Math.min(W, bw)
  bh = Math.min(H, bh)
  if ((bw * bh) / (W * H) > 0.35) return null
  const cx = (x0 + x1) / 2
  const cy = (y0 + y1) / 2
  return { x: Math.round(Math.max(0, Math.min(W - bw, cx - bw / 2))), y: Math.round(Math.max(0, Math.min(H - bh, cy - bh / 2))), w: Math.round(bw), h: Math.round(bh) }
}

async function cropB64(b64: string, b: Box, W: number, H: number) {
  const bmp = await createImageBitmap(b64ToBlob(b64, 'image/png'))
  const c = new OffscreenCanvas(W, H)
  const x = c.getContext('2d')!
  x.imageSmoothingQuality = 'high'
  const sx = bmp.width / W
  const sy = bmp.height / H
  x.drawImage(bmp, b.x * sx, b.y * sy, b.w * sx, b.h * sy, 0, 0, W, H)
  bmp.close()
  return blobToB64(await c.convertToBlob({ type: 'image/png' }))
}

async function uncrop(blob: Blob, b: Box, W: number, H: number, key: 'green' | 'magenta') {
  const bmp = await createImageBitmap(blob)
  const c = new OffscreenCanvas(W, H)
  const x = c.getContext('2d')!
  x.fillStyle = key === 'green' ? '#00ff00' : '#ff00ff'
  x.fillRect(0, 0, W, H)
  x.imageSmoothingQuality = 'high'
  x.drawImage(bmp, b.x, b.y, b.w, b.h)
  bmp.close()
  return c.convertToBlob({ type: 'image/png' })
}

/** The picture with a region painted flat in the colour opposite to the key (the area to fill in). */
async function markArea(pic: Blob, mask: Blob, key: 'green' | 'magenta') {
  const bmp = await createImageBitmap(pic)
  const mb2 = await createImageBitmap(mask)
  const c = new OffscreenCanvas(bmp.width, bmp.height)
  const x = c.getContext('2d', { willReadFrequently: true })!
  x.drawImage(mb2, 0, 0, bmp.width, bmp.height)
  const m = x.getImageData(0, 0, bmp.width, bmp.height).data
  x.clearRect(0, 0, bmp.width, bmp.height)
  x.drawImage(bmp, 0, 0)
  const im = x.getImageData(0, 0, bmp.width, bmp.height)
  const col = key === 'green' ? [255, 0, 255] : [0, 255, 0]
  for (let i = 0; i < im.data.length; i += 4) if (m[i + 3] > 128) (im.data[i] = col[0]), (im.data[i + 1] = col[1]), (im.data[i + 2] = col[2])
  x.putImageData(im, 0, 0)
  bmp.close()
  mb2.close()
  return blobToB64(await c.convertToBlob({ type: 'image/png' }))
}

/** Share of the figure the part map paints as hair (magenta). */
async function hairShare(pm: Blob) {
  const bmp = await createImageBitmap(pm)
  const w = 160
  const h = Math.round((bmp.height / bmp.width) * w)
  const c = new OffscreenCanvas(w, h)
  const x = c.getContext('2d', { willReadFrequently: true })!
  x.drawImage(bmp, 0, 0, w, h)
  bmp.close()
  const d = x.getImageData(0, 0, w, h).data
  let hair = 0
  let fig = 0
  for (let i = 0; i < d.length; i += 4) {
    const [r, g, b] = [d[i], d[i + 1], d[i + 2]]
    if (Math.abs(r - 128) < 30 && Math.abs(g - 128) < 30 && Math.abs(b - 128) < 30) continue
    fig++
    if (r > 180 && b > 180 && g < 90) hair++
  }
  return fig ? hair / fig : 0
}

/** How far the illustration's hair reaches, read off its part map (hair magenta, face green). */
async function hairLength(pm: Blob | null) {
  if (!pm) return null
  const bmp = await createImageBitmap(pm)
  const w = 180
  const h = Math.round((bmp.height / bmp.width) * w)
  const c = new OffscreenCanvas(w, h)
  const x = c.getContext('2d', { willReadFrequently: true })!
  x.drawImage(bmp, 0, 0, w, h)
  bmp.close()
  const d = x.getImageData(0, 0, w, h).data
  let fTop = h
  let fBot = -1
  let hBot = -1
  let top = h
  let bot = -1
  for (let i = 0; i < w * h; i++) {
    const [r, g, b] = [d[i * 4], d[i * 4 + 1], d[i * 4 + 2]]
    const y = (i / w) | 0
    if (g > 180 && r < 90 && b < 90) (fTop = Math.min(fTop, y)), (fBot = Math.max(fBot, y))
    if (r > 180 && b > 180 && g < 90) hBot = Math.max(hBot, y)
    // anything but the grey background is the figure
    if (!(Math.abs(r - 128) < 30 && Math.abs(g - 128) < 30 && Math.abs(b - 128) < 30)) (top = Math.min(top, y)), (bot = Math.max(bot, y))
  }
  if (fBot < 0 || hBot < 0) return null
  // a chibi (whole figure in frame, head a third of it or more): measured against the figure below the chin
  if (bot < h * 0.985 && (fBot - top) / Math.max(1, bot - top) > 0.3) {
    const f = (hBot - fBot) / Math.max(1, bot - fBot)
    return f < 0.05 ? 'jaw' : f < 0.18 ? 'neck' : f < 0.4 ? 'chest' : f < 0.65 ? 'waist' : 'long'
  }
  const lowerH = (fBot - fTop) * 0.45
  const r = (hBot - fBot) / Math.max(1, lowerH)
  return r < 0.5 ? 'jaw' : r < 1.6 ? 'neck' : r < 3.5 ? 'chest' : r < 6 ? 'waist' : 'long'
}

/** The picture with one region marked for the image model: in colour inside a red outline, the rest greyed out. */
async function guideImage(base: Blob, mask: Blob) {
  const bb = await createImageBitmap(base)
  const mb = await createImageBitmap(mask)
  const w = bb.width
  const h = bb.height
  const c = new OffscreenCanvas(w, h)
  const x = c.getContext('2d', { willReadFrequently: true })!
  x.drawImage(mb, 0, 0, w, h)
  const m = x.getImageData(0, 0, w, h).data
  x.clearRect(0, 0, w, h)
  x.fillStyle = '#fff'
  x.fillRect(0, 0, w, h)
  x.drawImage(bb, 0, 0, w, h)
  const im = x.getImageData(0, 0, w, h)
  const d = im.data
  const on = (i: number) => m[i * 4 + 3] > 128
  const t = Math.max(2, Math.round(w / 300))
  for (let y = 0; y < h; y++)
    for (let xx = 0; xx < w; xx++) {
      const i = y * w + xx
      const j = i * 4
      if (on(i)) {
        // outline: a marked pixel with an unmarked one nearby
        let edge = false
        for (let dy = -t; dy <= t && !edge; dy += t) for (let dx = -t; dx <= t && !edge; dx += t) {
          const X = xx + dx
          const Y = y + dy
          if (X >= 0 && Y >= 0 && X < w && Y < h && !on(Y * w + X)) edge = true
        }
        if (edge) (d[j] = 255), (d[j + 1] = 0), (d[j + 2] = 0)
      } else for (let k = 0; k < 3; k++) d[j + k] = Math.round(d[j + k] * 0.3 + 205 * 0.7)
    }
  x.putImageData(im, 0, 0)
  bb.close()
  mb.close()
  return blobToB64(await c.convertToBlob({ type: 'image/png' }))
}

/** Asks the image model for one part again (with where it is marked, or how long the hair is, when known). */
export async function drawPart(g: Gen, kind: string, help?: { guide?: Blob; len?: string; crop?: Box | null }) {
  const ai = await blobToB64(g.blobs.ai ?? g.blobs.original)
  const nohair = g.blobs.nohair ? await blobToB64(g.blobs.nohair) : ai
  const onBody = ['body', 'bodyNoArms', 'upperBody', 'lowerBody', 'neck', 'armL', 'armR'].includes(kind)
  const extra = ['hairFront', 'hairBack'].includes(kind) ? [nohair] : []
  const opt = new URLSearchParams()
  if (help?.guide) {
    extra.push(await guideImage(g.blobs[onBody ? 'nohair' : 'ai'] ?? g.blobs.original, help.guide))
    opt.set('guide', '1')
  }
  if (help?.len && kind === 'hairBack') opt.set('len', help.len)
  const spec = `${kind === 'hairFrontAlt' ? 'hairFrontKeep' : kind}${opt.size ? `?${opt}` : ''}`
  const crop = help?.crop && HEAD_PARTS.has(`part:${kind}`) ? help.crop : null
  if (crop) {
    const bmp = await createImageBitmap(g.blobs.ai ?? g.blobs.original)
    const [W, H] = [bmp.width, bmp.height]
    bmp.close()
    const src = await cropB64(onBody ? nohair : ai, crop, W, H)
    const ex = await Promise.all(extra.map((e) => cropB64(e, crop, W, H)))
    const r = await withRetry(() => window.mb.ai.edit(src, 'image/png', `part:${spec}`, g.key, g.aspect, ex.length ? ex : undefined))
    return uncrop(b64ToBlob(r.data, r.mime), crop, W, H, g.key)
  }
  const r = await withRetry(() => window.mb.ai.edit(onBody ? nohair : ai, 'image/png', `part:${spec}`, g.key, g.aspect, extra.length ? extra : undefined))
  return b64ToBlob(r.data, r.mime)
}

const extOf = (b: Blob) => (b.type.includes('jpeg') ? 'jpg' : b.type.includes('webp') ? 'webp' : 'png')

/** gen/ files + gen/meta.json for a model folder. */
export function genFiles(g: Gen) {
  const files: Record<string, Blob> = {}
  const names: Record<string, string> = {}
  for (const [k, b] of Object.entries(g.blobs)) {
    if (!b) continue
    names[k] = `${k}.${extOf(b)}`
    files[`gen/${names[k]}`] = b
  }
  const ex = g.expressions.map((e, i) => {
    const f = `expr-${i}.${extOf(e.blob)}`
    files[`gen/${f}`] = e.blob
    return { name: e.name, file: f }
  })
  const meta = { version: 1, key: g.key, aspect: g.aspect, analysis: g.analysis, files: names, expressions: ex, q: g.q ?? {}, pick: g.pick }
  files['gen/meta.json'] = new Blob([JSON.stringify(meta)], { type: 'application/json' })
  return files
}

export async function loadGen(modelId: string): Promise<Gen | null> {
  const base = `mbfile://models/${modelId}/gen/`
  let meta: {
    key: Gen['key']
    aspect: string
    analysis?: Analysis
    files: Record<string, string>
    expressions: { name: string; file: string }[]
    q?: Record<string, number>
    pick?: string
  }
  try {
    const r = await fetch(base + 'meta.json', { cache: 'no-store' })
    if (!r.ok) return null
    meta = await r.json()
  } catch {
    return null
  }
  const get = async (f: string) => (await fetch(base + f, { cache: 'no-store' })).blob()
  const blobs: Record<string, Blob> = {}
  await Promise.all(Object.entries(meta.files).map(async ([k, f]) => (blobs[k] = await get(f))))
  const expressions = await Promise.all(meta.expressions.map(async (e) => ({ name: e.name, blob: await get(e.file) })))
  return { key: meta.key, aspect: meta.aspect, analysis: meta.analysis, blobs, expressions, q: meta.q, pick: meta.pick }
}

/** Built layers -> model layers + image files (keys prefixed so a rebuild never collides with cached images). */
export function layersFrom(res: BuildOut, prefix = '') {
  const files: Record<string, Blob> = {}
  const images: Record<string, string> = {}
  const layers: MbLayer[] = res.layers.map((l, i) => {
    const key = `${prefix}l${i}-${l.meta.role}`
    files[`images/${key}.png`] = l.png
    images[key] = URL.createObjectURL(l.png)
    const meta = { ...l.meta }
    // expressions are drawn from their prompt; show the preset's label
    if (meta.expression) {
      const label = exprLabel(meta.expression)
      meta.name = meta.name.replace(meta.expression, label)
      meta.expression = label
    }
    return { ...meta, image: key }
  })
  return { layers, images, files }
}

/**
 * Redraws the chosen parts of a saved model and rebuilds it. Tuning the user did (rig sliders, layer visibility is
 * rebuilt) and expressions added later are kept; the rig's measured geometry comes from the new build.
 */
export async function redrawParts(
  modelId: string,
  model: MbModel,
  kinds: string[],
  step: (msg: string) => void
): Promise<{ model: MbModel; files: Record<string, Blob>; q: Record<string, number>; kept: string[] }> {
  const g = await loadGen(modelId)
  if (!g) throw new Error('このモデルには、描いたパーツが保存されていません（v0.11 より前に作ったモデルです）。新しく作り直してください。')
  const labels = Object.fromEntries(REDRAWABLE.map((r) => [r.kind, r.label]))
  const old: Record<string, Blob> = { ...g.blobs }
  // the front hair is drawn both ways again (drawn alone, kept from the illustration); the better one is used
  const draws = kinds.flatMap((k) => (k === 'hairFront' ? ['hairFront', 'hairFrontAlt'] : [k]))
  let done = 0
  step(`描いています（0/${draws.length}）`)
  await Promise.all(
    draws.map(async (k) => {
      g.blobs[k] = await drawPart(g, k)
      step(`描いています（${++done}/${draws.length}）: ${labels[k] ?? labels.hairFront}`)
    })
  )
  step('組み直しています')
  const oldQ = { ...(g.q ?? {}) }
  let res = await buildGen(g)
  g.q = partQuality(res.notes)
  g.pick = frontPick(res.notes)
  // a new drawing that fits worse than the one it replaces is dropped (image models now and then draw something else)
  const worse = kinds.filter((k) => {
    const qk = REDRAWABLE.find((r) => r.kind === k)?.q
    return qk != null && oldQ[qk] != null && (g.q![qk] ?? 0) < oldQ[qk] - 0.02
  })
  if (worse.length) {
    for (const k of worse) for (const kk of k === 'hairFront' ? ['hairFront', 'hairFrontAlt'] : [k]) g.blobs[kk] = old[kk]
    step('合わなかったパーツを元に戻して組み直しています')
    res = await buildGen(g)
    g.q = partQuality(res.notes)
  g.pick = frontPick(res.notes)
  }
  const built = layersFrom(res, `r${Date.now().toString(36)}-`)
  // expressions added after creation are not in gen/: keep their layers
  const genExpr = new Set(built.layers.filter((l) => l.role === 'expression').map((l) => l.expression))
  const kept = model.layers.filter((l) => l.role === 'expression' && !genExpr.has(l.expression))
  const layers = [...built.layers]
  const hf = layers.findIndex((l) => l.role === 'hairFront')
  layers.splice(hf >= 0 ? hf : layers.length, 0, ...kept)
  const images = { ...built.images }
  for (const l of kept) images[l.image] = model.images[l.image]
  const geo = res.rig
  const rig: RigConfig = { ...model.rig, faceCenter: geo.faceCenter, faceRadius: geo.faceRadius, eyeLine: geo.eyeLine, neck: geo.neck, hip: geo.hip }
  const next: MbModel = { ...model, layers, images, rig, updatedAt: Date.now() }
  const files: Record<string, Blob> = { ...built.files, ...genFiles(g), 'labels.png': res.labels, 'thumb.png': res.thumbnail }
  if (res.source) files['source.png'] = res.source
  return { model: next, files, q: g.q, kept: worse }
}
