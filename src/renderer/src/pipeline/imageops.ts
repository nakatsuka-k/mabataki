// Small, dependency-free raster toolkit used by the layer builder (runs inside a worker).

export interface Img {
  w: number
  h: number
  data: Uint8ClampedArray // RGBA
}

export type Mask = Uint8Array // 0/1 per pixel (or 0..255 for soft masks)

export function makeImg(w: number, h: number): Img {
  return { w, h, data: new Uint8ClampedArray(w * h * 4) }
}

export async function decode(blob: Blob, w?: number, h?: number): Promise<Img> {
  const bmp = await createImageBitmap(blob)
  const W = w ?? bmp.width
  const H = h ?? bmp.height
  const c = new OffscreenCanvas(W, H)
  const ctx = c.getContext('2d', { willReadFrequently: true })!
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(bmp, 0, 0, W, H)
  bmp.close()
  const d = ctx.getImageData(0, 0, W, H)
  return { w: W, h: H, data: d.data }
}

export async function encodePng(img: Img): Promise<Blob> {
  const c = new OffscreenCanvas(img.w, img.h)
  const ctx = c.getContext('2d')!
  ctx.putImageData(new ImageData(img.data as unknown as Uint8ClampedArray<ArrayBuffer>, img.w, img.h), 0, 0)
  return c.convertToBlob({ type: 'image/png' })
}

export function resizeImg(img: Img, W: number, H: number): Img {
  if (img.w === W && img.h === H) return img
  const src = new OffscreenCanvas(img.w, img.h)
  src.getContext('2d')!.putImageData(new ImageData(img.data as unknown as Uint8ClampedArray<ArrayBuffer>, img.w, img.h), 0, 0)
  const c = new OffscreenCanvas(W, H)
  const ctx = c.getContext('2d', { willReadFrequently: true })!
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(src, 0, 0, W, H)
  return { w: W, h: H, data: ctx.getImageData(0, 0, W, H).data }
}

/** Distance transform (two-pass chamfer, approx Euclidean) from pixels where mask != 0. */
export function distanceFrom(mask: Mask, w: number, h: number): Float32Array {
  const INF = 1e9
  const d = new Float32Array(w * h)
  for (let i = 0; i < d.length; i++) d[i] = mask[i] ? 0 : INF
  const a = 1
  const b = Math.SQRT2
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      let v = d[i]
      if (v === 0) continue
      if (x > 0) v = Math.min(v, d[i - 1] + a)
      if (y > 0) {
        v = Math.min(v, d[i - w] + a)
        if (x > 0) v = Math.min(v, d[i - w - 1] + b)
        if (x < w - 1) v = Math.min(v, d[i - w + 1] + b)
      }
      d[i] = v
    }
  }
  for (let y = h - 1; y >= 0; y--) {
    for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x
      let v = d[i]
      if (v === 0) continue
      if (x < w - 1) v = Math.min(v, d[i + 1] + a)
      if (y < h - 1) {
        v = Math.min(v, d[i + w] + a)
        if (x < w - 1) v = Math.min(v, d[i + w + 1] + b)
        if (x > 0) v = Math.min(v, d[i + w - 1] + b)
      }
      d[i] = v
    }
  }
  return d
}

export function dilate(mask: Mask, w: number, h: number, r: number): Mask {
  if (r <= 0) return mask.slice()
  const d = distanceFrom(mask, w, h)
  const out = new Uint8Array(w * h)
  for (let i = 0; i < out.length; i++) out[i] = d[i] <= r ? 1 : 0
  return out
}

export function erode(mask: Mask, w: number, h: number, r: number): Mask {
  if (r <= 0) return mask.slice()
  const inv = new Uint8Array(w * h)
  for (let i = 0; i < inv.length; i++) inv[i] = mask[i] ? 0 : 1
  const d = distanceFrom(inv, w, h)
  const out = new Uint8Array(w * h)
  for (let i = 0; i < out.length; i++) out[i] = d[i] > r ? 1 : 0
  return out
}

export const close = (m: Mask, w: number, h: number, r: number) => erode(dilate(m, w, h, r), w, h, r)
export const open = (m: Mask, w: number, h: number, r: number) => dilate(erode(m, w, h, r), w, h, r)

export interface Component {
  label: number
  area: number
  x0: number
  y0: number
  x1: number
  y1: number
  cx: number
  cy: number
}

/** 4-connected components. Returns label image (0 = none) and stats. */
export function components(mask: Mask, w: number, h: number): { labels: Int32Array; comps: Component[] } {
  const labels = new Int32Array(w * h)
  const comps: Component[] = []
  const stack = new Int32Array(w * h)
  let next = 1
  for (let s = 0; s < w * h; s++) {
    if (!mask[s] || labels[s]) continue
    const c: Component = { label: next, area: 0, x0: w, y0: h, x1: 0, y1: 0, cx: 0, cy: 0 }
    let sp = 0
    stack[sp++] = s
    labels[s] = next
    while (sp) {
      const i = stack[--sp]
      const x = i % w
      const y = (i / w) | 0
      c.area++
      c.cx += x
      c.cy += y
      if (x < c.x0) c.x0 = x
      if (x > c.x1) c.x1 = x
      if (y < c.y0) c.y0 = y
      if (y > c.y1) c.y1 = y
      if (x > 0 && mask[i - 1] && !labels[i - 1]) (labels[i - 1] = next), (stack[sp++] = i - 1)
      if (x < w - 1 && mask[i + 1] && !labels[i + 1]) (labels[i + 1] = next), (stack[sp++] = i + 1)
      if (y > 0 && mask[i - w] && !labels[i - w]) (labels[i - w] = next), (stack[sp++] = i - w)
      if (y < h - 1 && mask[i + w] && !labels[i + w]) (labels[i + w] = next), (stack[sp++] = i + w)
    }
    c.cx /= c.area
    c.cy /= c.area
    comps.push(c)
    next++
  }
  return { labels, comps }
}

export function fillHoles(mask: Mask, w: number, h: number): Mask {
  // flood the outside from the border; whatever stays unreached and is 0 is a hole
  const outside = new Uint8Array(w * h)
  const stack: number[] = []
  const push = (i: number) => {
    if (!mask[i] && !outside[i]) {
      outside[i] = 1
      stack.push(i)
    }
  }
  for (let x = 0; x < w; x++) push(x), push((h - 1) * w + x)
  for (let y = 0; y < h; y++) push(y * w), push(y * w + w - 1)
  while (stack.length) {
    const i = stack.pop()!
    const x = i % w
    const y = (i / w) | 0
    if (x > 0) push(i - 1)
    if (x < w - 1) push(i + 1)
    if (y > 0) push(i - w)
    if (y < h - 1) push(i + w)
  }
  const out = new Uint8Array(w * h)
  for (let i = 0; i < out.length; i++) out[i] = mask[i] || !outside[i] ? 1 : 0
  return out
}

export function and(a: Mask, b: Mask): Mask {
  const o = new Uint8Array(a.length)
  for (let i = 0; i < a.length; i++) o[i] = a[i] && b[i] ? 1 : 0
  return o
}
export function or(a: Mask, b: Mask): Mask {
  const o = new Uint8Array(a.length)
  for (let i = 0; i < a.length; i++) o[i] = a[i] || b[i] ? 1 : 0
  return o
}
export function sub(a: Mask, b: Mask): Mask {
  const o = new Uint8Array(a.length)
  for (let i = 0; i < a.length; i++) o[i] = a[i] && !b[i] ? 1 : 0
  return o
}
export function count(m: Mask) {
  let n = 0
  for (let i = 0; i < m.length; i++) if (m[i]) n++
  return n
}

export function bbox(m: Mask, w: number, h: number) {
  let x0 = w
  let y0 = h
  let x1 = -1
  let y1 = -1
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (m[y * w + x]) {
        if (x < x0) x0 = x
        if (x > x1) x1 = x
        if (y < y0) y0 = y
        if (y > y1) y1 = y
      }
    }
  }
  if (x1 < 0) return null
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 }
}

export function rectMask(w: number, h: number, x0: number, y0: number, x1: number, y1: number): Mask {
  const m = new Uint8Array(w * h)
  const ax = Math.max(0, Math.floor(x0))
  const ay = Math.max(0, Math.floor(y0))
  const bx = Math.min(w - 1, Math.ceil(x1))
  const by = Math.min(h - 1, Math.ceil(y1))
  for (let y = ay; y <= by; y++) m.fill(1, y * w + ax, y * w + bx + 1)
  return m
}

export function ellipseMask(w: number, h: number, cx: number, cy: number, rx: number, ry: number): Mask {
  const m = new Uint8Array(w * h)
  for (let y = Math.max(0, Math.floor(cy - ry)); y <= Math.min(h - 1, Math.ceil(cy + ry)); y++) {
    for (let x = Math.max(0, Math.floor(cx - rx)); x <= Math.min(w - 1, Math.ceil(cx + rx)); x++) {
      const u = (x - cx) / rx
      const v = (y - cy) / ry
      if (u * u + v * v <= 1) m[y * w + x] = 1
    }
  }
  return m
}

/** Separable box blur on a float field. */
export function blurField(f: Float32Array, w: number, h: number, r: number): Float32Array {
  if (r <= 0) return f.slice()
  const tmp = new Float32Array(w * h)
  const out = new Float32Array(w * h)
  const win = r * 2 + 1
  for (let y = 0; y < h; y++) {
    let acc = 0
    for (let x = -r; x <= r; x++) acc += f[y * w + Math.min(w - 1, Math.max(0, x))]
    for (let x = 0; x < w; x++) {
      tmp[y * w + x] = acc / win
      const a = Math.min(w - 1, x + r + 1)
      const b = Math.max(0, x - r)
      acc += f[y * w + a] - f[y * w + b]
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0
    for (let y = -r; y <= r; y++) acc += tmp[Math.min(h - 1, Math.max(0, y)) * w + x]
    for (let y = 0; y < h; y++) {
      out[y * w + x] = acc / win
      const a = Math.min(h - 1, y + r + 1)
      const b = Math.max(0, y - r)
      acc += tmp[a * w + x] - tmp[b * w + x]
    }
  }
  return out
}

/** Soft 0..255 alpha from a binary mask with a small feather. */
export function feather(m: Mask, w: number, h: number, r: number): Uint8Array {
  const f = new Float32Array(w * h)
  for (let i = 0; i < f.length; i++) f[i] = m[i] ? 1 : 0
  const b = blurField(f, w, h, r)
  const out = new Uint8Array(w * h)
  for (let i = 0; i < out.length; i++) out[i] = Math.round(Math.min(1, b[i] * 1.0) * 255)
  return out
}

/**
 * Push-pull inpainting: fills pixels where known == 0 with a smooth extension of the known pixels.
 * Operates on RGB; alpha is left to the caller.
 */
export function pushPull(img: Img, known: Mask, fill: Mask) {
  const { w, h } = img
  type Level = { w: number; h: number; c: Float32Array; a: Float32Array }
  const base: Level = { w, h, c: new Float32Array(w * h * 3), a: new Float32Array(w * h) }
  for (let i = 0; i < w * h; i++) {
    const k = known[i] ? 1 : 0
    base.a[i] = k
    base.c[i * 3] = img.data[i * 4] * k
    base.c[i * 3 + 1] = img.data[i * 4 + 1] * k
    base.c[i * 3 + 2] = img.data[i * 4 + 2] * k
  }
  const levels: Level[] = [base]
  while (levels[levels.length - 1].w > 1 || levels[levels.length - 1].h > 1) {
    const p = levels[levels.length - 1]
    const nw = Math.max(1, Math.ceil(p.w / 2))
    const nh = Math.max(1, Math.ceil(p.h / 2))
    const n: Level = { w: nw, h: nh, c: new Float32Array(nw * nh * 3), a: new Float32Array(nw * nh) }
    for (let y = 0; y < nh; y++) {
      for (let x = 0; x < nw; x++) {
        let a = 0
        let r = 0
        let g = 0
        let b = 0
        for (let dy = 0; dy < 2; dy++) {
          for (let dx = 0; dx < 2; dx++) {
            const sx = Math.min(p.w - 1, x * 2 + dx)
            const sy = Math.min(p.h - 1, y * 2 + dy)
            const j = sy * p.w + sx
            a += p.a[j]
            r += p.c[j * 3]
            g += p.c[j * 3 + 1]
            b += p.c[j * 3 + 2]
          }
        }
        const i = y * nw + x
        // keep premultiplied sums normalised so weights stay in 0..1
        const s = a > 0 ? 1 / a : 0
        n.a[i] = Math.min(1, a)
        n.c[i * 3] = r * s * n.a[i]
        n.c[i * 3 + 1] = g * s * n.a[i]
        n.c[i * 3 + 2] = b * s * n.a[i]
      }
    }
    levels.push(n)
  }
  // pull: from coarse to fine, fill missing weight with upsampled colour
  for (let l = levels.length - 2; l >= 0; l--) {
    const f = levels[l]
    const c = levels[l + 1]
    for (let y = 0; y < f.h; y++) {
      for (let x = 0; x < f.w; x++) {
        const i = y * f.w + x
        const a = f.a[i]
        if (a >= 1) continue
        // bilinear sample of coarse level (normalised colour)
        const fx = Math.min(c.w - 1, Math.max(0, (x - 0.5) / 2))
        const fy = Math.min(c.h - 1, Math.max(0, (y - 0.5) / 2))
        const x0 = Math.floor(fx)
        const y0 = Math.floor(fy)
        const x1 = Math.min(c.w - 1, x0 + 1)
        const y1 = Math.min(c.h - 1, y0 + 1)
        const tx = fx - x0
        const ty = fy - y0
        const sample = (k: number) => {
          const g = (xx: number, yy: number) => {
            const j = yy * c.w + xx
            const ca = c.a[j]
            return ca > 0 ? c.c[j * 3 + k] / ca : 0
          }
          return (g(x0, y0) * (1 - tx) + g(x1, y0) * tx) * (1 - ty) + (g(x0, y1) * (1 - tx) + g(x1, y1) * tx) * ty
        }
        for (let k = 0; k < 3; k++) f.c[i * 3 + k] = f.c[i * 3 + k] + (1 - a) * sample(k)
        f.a[i] = 1
      }
    }
  }
  for (let i = 0; i < w * h; i++) {
    if (!fill[i]) continue
    img.data[i * 4] = base.c[i * 3]
    img.data[i * 4 + 1] = base.c[i * 3 + 1]
    img.data[i * 4 + 2] = base.c[i * 3 + 2]
  }
}

/** Extracts a cropped RGBA image from `src` using a 0..255 alpha. */
export function cutout(src: Img, alpha: Uint8Array, pad = 2) {
  const { w, h } = src
  const m = new Uint8Array(w * h)
  for (let i = 0; i < m.length; i++) m[i] = alpha[i] > 3 ? 1 : 0
  const bb = bbox(m, w, h)
  if (!bb) return null
  const x0 = Math.max(0, bb.x - pad)
  const y0 = Math.max(0, bb.y - pad)
  const x1 = Math.min(w, bb.x + bb.w + pad)
  const y1 = Math.min(h, bb.y + bb.h + pad)
  const out = makeImg(x1 - x0, y1 - y0)
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const si = (y * w + x) * 4
      const di = ((y - y0) * out.w + (x - x0)) * 4
      out.data[di] = src.data[si]
      out.data[di + 1] = src.data[si + 1]
      out.data[di + 2] = src.data[si + 2]
      out.data[di + 3] = Math.round((src.data[si + 3] * alpha[y * w + x]) / 255)
    }
  }
  return { img: out, rect: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } }
}

export function cloneImg(img: Img): Img {
  return { w: img.w, h: img.h, data: new Uint8ClampedArray(img.data) }
}

/** Mean |a-b| over the 3 colour channels for each pixel. */
export function diffField(a: Img, b: Img): Float32Array {
  const n = a.w * a.h
  const d = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const j = i * 4
    d[i] = (Math.abs(a.data[j] - b.data[j]) + Math.abs(a.data[j + 1] - b.data[j + 1]) + Math.abs(a.data[j + 2] - b.data[j + 2])) / 3
  }
  return d
}

export function shiftImg(img: Img, dx: number, dy: number): Img {
  if (!dx && !dy) return img
  const out = makeImg(img.w, img.h)
  for (let y = 0; y < img.h; y++) {
    const sy = Math.min(img.h - 1, Math.max(0, y - dy))
    for (let x = 0; x < img.w; x++) {
      const sx = Math.min(img.w - 1, Math.max(0, x - dx))
      const si = (sy * img.w + sx) * 4
      const di = (y * img.w + x) * 4
      out.data[di] = img.data[si]
      out.data[di + 1] = img.data[si + 1]
      out.data[di + 2] = img.data[si + 2]
      out.data[di + 3] = img.data[si + 3]
    }
  }
  return out
}

/** Finds the integer translation that best aligns `b` onto `a` (searches ±range px on a 1/2 scale). */
export function findShift(a: Img, b: Img, range = 10): { dx: number; dy: number } {
  const s = 2
  const w = Math.floor(a.w / s)
  const h = Math.floor(a.h / s)
  const lum = (img: Img) => {
    const f = new Float32Array(w * h)
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const j = (y * s * img.w + x * s) * 4
        f[y * w + x] = img.data[j] * 0.3 + img.data[j + 1] * 0.59 + img.data[j + 2] * 0.11
      }
    return f
  }
  const la = lum(a)
  const lb = lum(b)
  const r = Math.ceil(range / s)
  let best = { dx: 0, dy: 0, e: Infinity }
  const step = 3
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      let e = 0
      let n = 0
      for (let y = r; y < h - r; y += step) {
        for (let x = r; x < w - r; x += step) {
          e += Math.abs(la[y * w + x] - lb[(y + dy) * w + (x + dx)])
          n++
        }
      }
      e /= n
      if (e < best.e) best = { dx, dy, e }
    }
  }
  // b shifted by -d aligns with a
  return { dx: -best.dx * s, dy: -best.dy * s }
}
