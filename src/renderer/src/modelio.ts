import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import type { MbModel } from './engine/types'
import { uid } from './pipeline/run'
import { useApp } from './store'

const relOf = (key: string) => `images/${key}.png`

export async function refreshList() {
  useApp.getState().set({ models: await window.mb.models.list() })
}

export async function openModel(id: string) {
  const json = (await window.mb.models.read(id)) as MbModel
  const images: Record<string, string> = {}
  for (const [k, rel] of Object.entries(json.images)) images[k] = `mbfile://models/${id}/${rel}?t=${json.updatedAt}`
  const model: MbModel = { ...json, images }
  useApp.getState().set({ model, modelId: id, dirty: false, pending: {}, view: 'studio', selected: null })
  return model
}

export async function saveModel() {
  const { model, modelId, pending, set } = useApp.getState()
  if (!model || !modelId) return
  const disk = { ...model, images: Object.fromEntries(Object.keys(model.images).map((k) => [k, relOf(k)])) }
  // only keep image keys still referenced by a layer
  const used = new Set(model.layers.map((l) => l.image))
  disk.images = Object.fromEntries(Object.entries(disk.images).filter(([k]) => used.has(k)))
  const files: Record<string, Uint8Array> = {}
  for (const [rel, blob] of Object.entries(pending)) files[rel] = new Uint8Array(await blob.arrayBuffer())
  await window.mb.models.write(modelId, JSON.stringify(disk, null, 1), files)
  set({ dirty: false, pending: {} })
  refreshList()
}

/** Creates a new model folder from freshly built blobs. */
export async function createModel(model: MbModel, files: Record<string, Blob>) {
  const id = uid()
  const bin: Record<string, Uint8Array> = {}
  for (const [rel, blob] of Object.entries(files)) bin[rel] = new Uint8Array(await blob.arrayBuffer())
  const disk = { ...model, images: Object.fromEntries(Object.keys(model.images).map((k) => [k, relOf(k)])) }
  await window.mb.models.write(id, JSON.stringify(disk, null, 1), bin)
  await refreshList()
  return id
}

async function fetchBytes(url: string) {
  return new Uint8Array(await (await fetch(url)).arrayBuffer())
}

export async function exportMbtk(model: MbModel, modelId: string) {
  const files: Record<string, Uint8Array> = {}
  const used = new Set(model.layers.map((l) => l.image))
  for (const k of used) files[relOf(k)] = await fetchBytes(model.images[k])
  for (const extra of ['source.png', 'original.png', 'labels.png', 'thumb.png']) {
    try {
      files[extra] = await fetchBytes(`mbfile://models/${modelId}/${extra}`)
    } catch {}
  }
  const disk = { ...model, images: Object.fromEntries([...used].map((k) => [k, relOf(k)])) }
  files['model.json'] = strToU8(JSON.stringify(disk, null, 1))
  const zip = zipSync(files, { level: 6 })
  return window.mb.dialog.save(`${model.name}.mbtk`, zip, 'mbtk')
}

export async function importMbtk(bytes: Uint8Array) {
  const files = unzipSync(bytes)
  if (!files['model.json']) throw new Error('Mabatakiモデルではありません')
  const json = JSON.parse(strFromU8(files['model.json'])) as MbModel
  if (json.format !== 'mabataki') throw new Error('対応していない形式です')
  const id = uid()
  const bin: Record<string, Uint8Array> = {}
  for (const [k, v] of Object.entries(files)) if (k !== 'model.json' && !k.endsWith('/')) bin[k] = v
  await window.mb.models.write(id, JSON.stringify(json), bin)
  await refreshList()
  return id
}

/** Layered PSD (base layers only) for Live2D Cubism / Photoshop users. */
/**
 * Reads back a PSD written by exportPsd after it was touched up in Photoshop / CLIP STUDIO (the hybrid way: AI split,
 * then a person fixes details): layers are matched by name and their pictures and positions replaced. Returns the
 * names of the layers that were replaced.
 */
export async function importPsd(buf: ArrayBuffer) {
  const { readPsd } = await import('ag-psd')
  const psd = readPsd(buf)
  const flat: { name: string; left: number; top: number; canvas: HTMLCanvasElement }[] = []
  const walk = (ls: typeof psd.children) => {
    for (const l of ls ?? []) {
      if (l.children) walk(l.children)
      else if (l.canvas && l.name) flat.push({ name: l.name, left: l.left ?? 0, top: l.top ?? 0, canvas: l.canvas as HTMLCanvasElement })
    }
  }
  walk(psd.children)
  const st = useApp.getState()
  const model = st.model
  if (!model) return []
  const done: string[] = []
  const pending: Record<string, Blob> = { ...st.pending }
  const urls: Record<string, { key: string; url: string; rect: { x: number; y: number; w: number; h: number } }> = {}
  for (const l of model.layers) {
    // "名前 (role_side)" as written, or just the layer's name
    const hit = flat.find((f) => f.name.startsWith(`${l.name} (`) || f.name === l.name)
    if (!hit || !hit.canvas.width || !hit.canvas.height) continue
    const blob: Blob = await new Promise((r) => hit.canvas.toBlob((b) => r(b!), 'image/png'))
    const key = `${l.id}-psd-${Date.now().toString(36)}`
    pending[`images/${key}.png`] = blob
    urls[l.id] = { key, url: URL.createObjectURL(blob), rect: { x: hit.left, y: hit.top, w: hit.canvas.width, h: hit.canvas.height } }
    done.push(l.name)
  }
  if (!done.length) return done
  st.set({ pending })
  st.patchModel(
    (m) => {
      for (const l of m.layers) {
        const u = urls[l.id]
        if (!u) continue
        m.images[u.key] = u.url
        l.image = u.key
        l.rect = u.rect
      }
      return m
    },
    { structural: true }
  )
  return done
}

async function psdBuffer(model: MbModel) {
  const { writePsd } = await import('ag-psd')
  const roleName: Record<string, string> = {
    body: 'body', hairBack: 'hair_back', face: 'face', eye: 'eye', eyeClosed: 'eye_closed', eyeMask: 'eye_white_mask', iris: 'iris', mouth: 'mouth',
    mouthHalf: 'mouth_half', mouthOpen: 'mouth_open', expression: 'expression', hairFront: 'hair_front', extra: 'extra',
    legs: 'legs', arm: 'arm', hairAcc: 'hair_accessory', wing: 'wing', tail: 'tail'
  }
  const children = []
  for (const l of model.layers) {
    const img = new Image()
    // the layer pictures come from the app's own server: without this the canvas is "tainted" and cannot be read
    img.crossOrigin = 'anonymous'
    img.src = model.images[l.image]
    await img.decode()
    const c = document.createElement('canvas')
    c.width = l.rect.w
    c.height = l.rect.h
    c.getContext('2d')!.drawImage(img, 0, 0)
    children.push({
      name: `${l.name} (${roleName[l.role]}${l.side ? '_' + l.side : ''})`,
      top: l.rect.y,
      left: l.rect.x,
      canvas: c,
      hidden: l.role === 'eyeClosed' || l.role === 'eyeMask' || l.role === 'mouthHalf' || l.role === 'mouthOpen' || l.role === 'expression'
    })
  }
  const psd = { width: model.width, height: model.height, children }
  return writePsd(psd as never)
}

export async function exportPsd(model: MbModel) {
  const buf = await psdBuffer(model)
  return window.mb.dialog.save(`${model.name}.psd`, new Uint8Array(buf), 'psd')
}

// handle for scripted checks (round trip of the PSD export and import)
;(window as unknown as { __mabatakiPsd: unknown }).__mabatakiPsd = {
  roundTrip: async () => {
    const m = useApp.getState().model
    return m ? (await importPsd(await psdBuffer(m))).length + '/' + m.layers.length : 'no model'
  }
}
