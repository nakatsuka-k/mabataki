import { buildExpressionLayer, buildModel, type Analysis } from './build'
import { decode, encodePng, makeImg, resizeImg, type Img } from './imageops'

export type WorkerRequest =
  | {
      type: 'build'
      original: Blob
      partmap?: Blob
      eyesClosed?: Blob
      mouthOpen?: Blob
      mouthHalf?: Blob
      expressions: { name: string; blob: Blob }[]
      analysis?: Analysis
    }
  | { type: 'expression'; original: Blob; labels: Blob; rig: import('../engine/types').RigConfig; variant: Blob; name: string; id: string }

const post = (m: unknown) => (self as unknown as Worker).postMessage(m)

async function labelsToPng(lab: Uint8Array, w: number, h: number) {
  const img = makeImg(w, h)
  for (let i = 0; i < lab.length; i++) {
    img.data[i * 4] = lab[i]
    img.data[i * 4 + 3] = 255
  }
  return encodePng(img)
}

async function thumb(img: Img) {
  const s = 360 / Math.max(img.w, img.h)
  return encodePng(resizeImg(img, Math.round(img.w * s), Math.round(img.h * s)))
}

self.onmessage = async (e: MessageEvent<WorkerRequest>) => {
  const req = e.data
  try {
    if (req.type === 'build') {
      const original = await decode(req.original)
      const dec = async (b?: Blob) => (b ? decode(b, original.w, original.h) : undefined)
      const r = await buildModel(
        {
          original,
          partmap: await dec(req.partmap),
          eyesClosed: await dec(req.eyesClosed),
          mouthOpen: await dec(req.mouthOpen),
          mouthHalf: await dec(req.mouthHalf),
          expressions: await Promise.all(req.expressions.map(async (x) => ({ name: x.name, img: (await dec(x.blob))! }))),
          analysis: req.analysis
        },
        (stage, p) => post({ type: 'progress', stage, p })
      )
      const layers = await Promise.all(r.layers.map(async (l) => ({ meta: l.meta, png: await encodePng(l.img) })))
      post({
        type: 'done',
        result: {
          width: r.width,
          height: r.height,
          rig: r.rig,
          notes: r.notes,
          layers,
          labels: await labelsToPng(r.labels, r.width, r.height),
          thumbnail: await thumb(r.character)
        }
      })
    } else if (req.type === 'expression') {
      const original = await decode(req.original)
      const labImg = await decode(req.labels, original.w, original.h)
      const lab = new Uint8Array(original.w * original.h)
      for (let i = 0; i < lab.length; i++) lab[i] = labImg.data[i * 4]
      const variant = await decode(req.variant, original.w, original.h)
      const l = buildExpressionLayer(original, lab, req.rig, variant, req.name, req.id)
      post({ type: 'done', result: l ? { meta: l.meta, png: await encodePng(l.img) } : null })
    }
  } catch (err) {
    post({ type: 'error', message: (err as Error).message, stack: (err as Error).stack })
  }
}
