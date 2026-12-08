import { buildExpressionLayer, buildModel, type Analysis } from './build'
import { buildFromParts, partsSource } from './parts'
import { decode, encodePng, makeImg, resizeImg, type Img } from './imageops'

export type WorkerRequest =
  | {
      type: 'build'
      original: Blob
      partmap?: Blob
      eyesClosed?: Blob
      mouthOpen?: Blob
      mouthHalf?: Blob
      eyesEmpty?: Blob
      expressions: { name: string; blob: Blob }[]
      analysis?: Analysis
      parts?: { key: 'green' | 'magenta'; nohair: Blob; hairFront?: Blob; hairBack?: Blob; body?: Blob; bodyNoArms?: Blob; hairBangs?: Blob; hairSideL?: Blob; hairSideR?: Blob; upperBody?: Blob; lowerBody?: Blob; neck?: Blob; wingsTail?: Blob; armL?: Blob; armR?: Blob; partmapOrig?: Blob; accessories?: Blob; hairFrontAlt?: Blob }
    }
  | {
      type: 'expression'
      original: Blob
      labels: Blob
      rig: import('../engine/types').RigConfig
      variant: Blob
      name: string
      id: string
      zones?: { eyes: import('../engine/types').Rect[]; mouth?: import('../engine/types').Rect }
    }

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
      const base = {
        original,
        partmap: await dec(req.partmap),
        eyesClosed: await dec(req.eyesClosed),
        mouthOpen: await dec(req.mouthOpen),
        mouthHalf: await dec(req.mouthHalf),
        eyesEmpty: await dec(req.eyesEmpty),
        expressions: await Promise.all(req.expressions.map(async (x) => ({ name: x.name, img: (await dec(x.blob))! }))),
        analysis: req.analysis
      }
      const progress = (stage: string, p: number) => post({ type: 'progress', stage, p })
      let source: Blob | undefined
      let r
      if (req.parts) {
        const P = req.parts
        const input = { ...base, key: P.key, nohair: (await dec(P.nohair))!, hairFront: await dec(P.hairFront), hairBack: await dec(P.hairBack), body: await dec(P.body), bodyNoArms: await dec(P.bodyNoArms), hairBangs: await dec(P.hairBangs), hairSideL: await dec(P.hairSideL), hairSideR: await dec(P.hairSideR), upperBody: await dec(P.upperBody), lowerBody: await dec(P.lowerBody), neck: await dec(P.neck), wingsTail: await dec(P.wingsTail), armL: await dec(P.armL), armR: await dec(P.armR), partmapOrig: await dec(P.partmapOrig), accessories: await dec(P.accessories), hairFrontAlt: await dec(P.hairFrontAlt) }
        r = await buildFromParts(input, progress)
        source = await encodePng(partsSource(input))
      } else r = await buildModel(base, progress)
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
          thumbnail: await thumb(r.character),
          source,
          guides: r.guides
            ? Object.fromEntries(
                await Promise.all(
                  Object.entries(r.guides).map(async ([k, m]) => {
                    const img = { w: r.width, h: r.height, data: new Uint8ClampedArray(r.width * r.height * 4) }
                    for (let i = 0; i < m.length; i++) if (m[i]) img.data.set([255, 255, 255, 255], i * 4)
                    return [k, await encodePng(img)] as const
                  })
                )
              )
            : undefined
        }
      })
    } else if (req.type === 'expression') {
      const original = await decode(req.original)
      const labImg = await decode(req.labels, original.w, original.h)
      const lab = new Uint8Array(original.w * original.h)
      for (let i = 0; i < lab.length; i++) lab[i] = labImg.data[i * 4]
      const variant = await decode(req.variant, original.w, original.h)
      const ls = buildExpressionLayer(original, lab, req.rig, variant, req.name, req.id, req.zones)
      post({ type: 'done', result: await Promise.all(ls.map(async (l) => ({ meta: l.meta, png: await encodePng(l.img) }))) })
    }
  } catch (err) {
    post({ type: 'error', message: (err as Error).message, stack: (err as Error).stack })
  }
}
