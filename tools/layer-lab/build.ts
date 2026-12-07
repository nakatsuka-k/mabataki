// usage: jiti harness2.ts <dir>   (dir has orig/partmap/eyesClosed/mouthOpen .rgba at 896x1200)
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { buildModel, labelPreview } from '../../src/renderer/src/pipeline/build.ts'
const dir = process.argv[2]
const W = 896, H = 1200
const load = (f: string) => existsSync(`${dir}/${f}.rgba`) ? { w: W, h: H, data: new Uint8ClampedArray(readFileSync(`${dir}/${f}.rgba`)) } : undefined
const t0 = performance.now()
const r = await buildModel({ original: load('orig')!, partmap: load('partmap'), eyesClosed: load('eyesClosed'), mouthOpen: load('mouthOpen') })
const out = `${dir}/out`
mkdirSync(out, { recursive: true })
const meta: any[] = []
for (const l of r.layers) { writeFileSync(`${out}/${l.meta.id}.rgba`, l.img.data); meta.push({ ...l.meta, iw: l.img.w, ih: l.img.h }) }
writeFileSync(`${out}/meta.json`, JSON.stringify({ layers: meta, rig: r.rig, notes: r.notes }, null, 1))
writeFileSync(`${out}/labels.rgba`, labelPreview(r.labels, W, H).data)
console.log(dir, Math.round(performance.now() - t0) + 'ms', r.notes.join(' '), r.layers.map((l) => l.meta.role).join(','))
