// Orchestrates one "illustration -> model" run: preprocessing, AI calls (through the main process), and the worker build.
import type { MbLayer, MbModel, RigConfig } from '../engine/types'
import type { Analysis } from './build'
import type { WorkerRequest } from './worker'

export type StepId = 'prepare' | 'analyze' | 'nohair' | 'hairParts' | 'partmap' | 'eyesClosed' | 'eyesEmpty' | 'mouthOpen' | 'mouthHalf' | 'expressions' | 'build' | 'save'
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
  if (opts.useImageAI && opts.parts) {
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
      { id: 'hairParts', kind: 'part:hairFront', expr: prep.key, src: aiB64, extra: [editSrc] },
      { id: 'hairParts', kind: 'part:hairBack', expr: prep.key, src: aiB64, extra: [editSrc] },
      { id: 'hairParts', kind: 'part:body', expr: prep.key, src: editSrc },
      // where the illustration really has hair (drawn hair is kept inside it)
      { id: 'hairParts', kind: 'partmapOrig', src: aiB64 }
    )
  }
  if (opts.useImageAI) {
    imageJobs.push(
      { id: 'partmap', kind: 'partmap', src: editSrc },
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
  const queue = [...imageJobs]
  const worker = async () => {
    while (queue.length) {
      const job = queue.shift()!
      const c = counters[job.id]!
      if (c.done === 0) cb.step(job.id, 'running', c.total > 1 ? `0/${c.total}` : job.id === 'expressions' ? job.expr : undefined)
      try {
        const r = await withRetry(() => mb.ai.edit(job.src, 'image/png', job.kind === 'partmapOrig' ? 'partmap' : job.kind, job.expr, prep.aspect, job.extra))
        const blob = b64ToBlob(r.data, r.mime)
        if (job.id === 'expressions') exprBlobs.push({ name: job.expr!, blob })
        else if (job.kind.startsWith('part:')) parts[job.kind.slice(5)] = blob
        else if (job.kind === 'partmapOrig') parts.partmapOrig = blob
        else variants[job.kind] = blob
        c.done++
        cb.step(job.id, c.done === c.total ? 'done' : 'running', c.total > 1 ? `${c.done}/${c.total}` : undefined)
        cb.preview?.(job.kind.startsWith('part:') ? job.kind.slice(5) : job.kind, URL.createObjectURL(blob))
      } catch (e) {
        cb.step(job.id, 'error', (e as Error).message)
      }
    }
  }
  tasks.push(...[0, 1, 2, 3].map(worker))
  await Promise.all(tasks)

  cb.step('build', 'running')
  type Out = {
    width: number
    height: number
    rig: RigConfig
    notes: string[]
    layers: { meta: Omit<MbLayer, 'image'>; png: Blob }[]
    labels: Blob
    thumbnail: Blob
    source?: Blob
  }
  const build = (P: Record<string, Blob>) =>
    runWorker<Out>(
      {
        type: 'build',
        original: prep.original,
        partmap: variants.partmap,
        eyesClosed: variants.eyesClosed,
        mouthOpen: variants.mouthOpen,
        mouthHalf: variants.mouthHalf,
        eyesEmpty: variants.eyesEmpty,
        expressions: exprBlobs,
        analysis,
        parts: usingParts
          ? { key: prep.key, nohair: P.nohair, hairFront: P.hairFront, hairBack: P.hairBack, body: P.body, partmapOrig: P.partmapOrig }
          : undefined
      },
      (_s, p) => cb.progress?.(p)
    )
  let res = await build(parts)
  // a drawn part that lies mostly outside where the illustration has it (invented hair, a gap over the crown)
  // is drawn once more; each part keeps whichever drawing fits better
  if (usingParts) {
    const quality = (notes: string[]) =>
      Object.fromEntries(notes.filter((x) => x.startsWith('q:')).map((x) => [x.split(':')[1], Number(x.split(':')[2])]))
    const NAMES: Record<string, string> = { front: 'hairFront', back: 'hairBack', body: 'body' }
    const q1 = quality(res.notes)
    const bad = Object.keys(q1).filter((k) => NAMES[k] && q1[k] < 0.8)
    if (bad.length) {
      const label: Record<string, string> = { front: '前髪', back: '後ろ髪', body: '体' }
      cb.step('hairParts', 'running', `${bad.map((k) => label[k]).join('・')}を描き直し`)
      const redo: Record<string, Blob> = {}
      const nohairB64 = await blobToB64(parts.nohair)
      await Promise.all(
        bad.map(async (k) => {
          const kind = NAMES[k]
          try {
            const r = await withRetry(() =>
              mb.ai.edit(kind === 'body' ? nohairB64 : aiB64, 'image/png', `part:${kind}`, prep.key, prep.aspect, kind === 'body' ? undefined : [nohairB64])
            )
            redo[kind] = b64ToBlob(r.data, r.mime)
          } catch {}
        })
      )
      if (Object.keys(redo).length) {
        cb.step('build', 'running', '描き直した部品で組み直し')
        const res2 = await build({ ...parts, ...redo })
        const q2 = quality(res2.notes)
        let reverted = false
        for (const k of bad) {
          const kind = NAMES[k]
          if (!redo[kind]) continue
          if ((q2[k] ?? 0) >= q1[k]) parts[kind] = redo[kind]
          else reverted = true
        }
        res = reverted ? await build(parts) : res2
      }
      cb.step('hairParts', 'done', `${bad.map((k) => label[k]).join('・')}を描き直しました`)
    }
  }
  cb.step('build', 'done', `${res.layers.length} レイヤー`)

  // source.png is what later expressions are drawn from: with drawn parts that is the hairless character
  const files: Record<string, Blob> = { 'source.png': res.source ?? prep.original, 'labels.png': res.labels, 'thumb.png': res.thumbnail }
  if (res.source) files['original.png'] = prep.original
  const images: Record<string, string> = {}
  const layers: MbLayer[] = res.layers.map((l, i) => {
    const key = `l${i}-${l.meta.role}`
    files[`images/${key}.png`] = l.png
    images[key] = URL.createObjectURL(l.png)
    return { ...l.meta, image: key }
  })
  const now = Date.now()
  const model: MbModel = {
    format: 'mabataki',
    version: 1,
    name: opts.name || analysis?.name || 'あたらしいモデル',
    width: res.width,
    height: res.height,
    layers,
    rig: res.rig,
    expressions: exprBlobs.map((e, i) => ({ name: e.name, key: String(i + 1) })),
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
