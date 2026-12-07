// usage: npx jiti tools/layer-lab/parts.ts <dir>   (drawn-parts build; dir: orig nohair front back body partmap partmapOrig
// eyesClosed mouthOpen mouthHalf [expr1 expr2] as raw 896x1200 RGBA .rgba; output in <dir>/out like build.ts, eval.py works on it)
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { buildFromParts, partsSource } from '../../src/renderer/src/pipeline/parts.ts'
const dir = process.argv[2]
const W = 896, H = 1200
const load = (f: string) => existsSync(`${dir}/${f}.rgba`) ? { w: W, h: H, data: new Uint8ClampedArray(readFileSync(`${dir}/${f}.rgba`)) } : undefined
const t0 = performance.now()
const exprs = [['にっこり', 'expr1'], ['びっくり', 'expr2'], ['てれ', 'expr3'], ['むっ', 'expr4']].filter(([, f]) => load(f)).map(([name, f]) => ({ name, img: load(f)! }))
const input = { expressions: exprs, original: load('orig')!, key: 'green', nohair: load('nohair')!, hairFront: load('front'), hairBack: load('back'), body: load('body'), partmapOrig: load('partmapOrig'), accessories: load('accessories'), hairFrontAlt: load('frontkeep'), partmap: load('partmap'), eyesClosed: load('eyesClosed'), mouthOpen: load('mouthOpen'), mouthHalf: load('mouthHalf'), eyesEmpty: load('eyesEmpty') } as const
const r = await buildFromParts(input as any)
const out = `${dir}/out`
mkdirSync(out, { recursive: true })
const meta: any[] = []
for (const l of r.layers) { writeFileSync(`${out}/${l.meta.id}.rgba`, l.img.data); meta.push({ ...l.meta, iw: l.img.w, ih: l.img.h }) }
writeFileSync(`${out}/meta.json`, JSON.stringify({ layers: meta, rig: r.rig, notes: r.notes }, null, 1))
writeFileSync(`${out}/character.rgba`, r.character.data)
writeFileSync(`${out}/labelsraw.bin`, r.labels)
writeFileSync(`${out}/source.rgba`, partsSource(input as any).data)
console.log(dir, Math.round(performance.now() - t0) + 'ms', r.notes.join(' '), r.layers.map((l) => l.meta.role).join(','))
