// Vowel (あいうえお) estimation from the microphone signal.
// Linear prediction (autocorrelation + Levinson-Durbin) gives the vocal-tract resonances F1/F2; each vowel's weight
// comes from the log-distance to its F1/F2 centre. Ported from Keshin2D Unlimited's js/lipsync.js
// (https://github.com/sa2kiryo/Keshin2D-Unlimited, MIT License, Copyright (c) 2026 ろてじん, Copyright (c) 2026 Kakko).

export const VOWELS = ['a', 'i', 'u', 'e', 'o'] as const
export type Vowel = (typeof VOWELS)[number]
export type VowelWeights = Record<Vowel, number>

/** Typical Japanese vowel formants in Hz (adult, slightly male); `scale` shifts them for higher voices. */
const BASE: Record<Vowel, [number, number]> = { a: [780, 1250], i: [290, 2300], u: [330, 1350], e: [480, 1900], o: [480, 850] }

export function lpc(x: Float64Array, P: number): Float64Array | null {
  const n = x.length
  const R = new Float64Array(P + 1)
  for (let k = 0; k <= P; k++) {
    let s = 0
    for (let i = k; i < n; i++) s += x[i] * x[i - k]
    R[k] = s
  }
  if (R[0] < 1e-9) return null
  R[0] *= 1.0001 // a touch of white noise keeps the recursion stable
  const a = new Float64Array(P + 1)
  const t = new Float64Array(P + 1)
  a[0] = 1
  let E = R[0]
  for (let i = 1; i <= P; i++) {
    let acc = R[i]
    for (let j = 1; j < i; j++) acc += a[j] * R[i - j]
    const k = -acc / E
    t.set(a)
    for (let j = 1; j < i; j++) a[j] = t[j] + k * t[i - j]
    a[i] = k
    E *= 1 - k * k
    if (E <= 0) return null
  }
  return a
}

/** Peaks of the LPC envelope, low to high: [Hz, power]. */
export function formants(a: Float64Array, fs: number): [number, number][] {
  const P = a.length - 1
  const pk: [number, number][] = []
  let p2 = 0
  let p1 = 0
  for (let f = 150; f <= 3600; f += 20) {
    const w = (2 * Math.PI * f) / fs
    let re = 1
    let im = 0
    for (let k = 1; k <= P; k++) {
      re += a[k] * Math.cos(k * w)
      im -= a[k] * Math.sin(k * w)
    }
    const p = 1 / (re * re + im * im)
    if (p1 > p2 && p1 >= p && f > 190) pk.push([f - 20, p1])
    p2 = p1
    p1 = p
  }
  return pk
}

/** F2 = strongest peak above F1 (high voices put weak harmonic peaks in between, so the first one is unreliable). */
function pickF2(pk: [number, number][], f1: number) {
  let best: [number, number] | null = null
  for (const q of pk) if (q[0] >= Math.max(f1 + 250, 650) && q[0] <= 3000 && (!best || q[1] > best[1])) best = q
  return best
}

export class VowelEstimator {
  /** Formant scale for the speaker (1 = adult male, ~1.15 typical, ~1.25 high voices). */
  scale = 1.15
  centers: Partial<Record<Vowel, [number, number]>> = {}
  w: VowelWeights = { a: 0.2, i: 0.2, u: 0.2, e: 0.2, o: 0.2 }
  f1 = 0
  f2 = 0
  voiced = 0
  private x: Float64Array | null = null

  /** Feeds one analysis window (time domain, any sample rate). Returns the smoothed weights. */
  update(buf: Float32Array, sampleRate: number, level: number, dt: number): VowelWeights {
    const dec = Math.max(1, Math.round(sampleRate / 11025))
    const fs = sampleRate / dec
    const n = Math.floor(buf.length / dec)
    if (!this.x || this.x.length !== n) this.x = new Float64Array(n)
    const x = this.x
    let zc = 0
    for (let i = 1; i < buf.length; i++) if (buf[i] >= 0 !== buf[i - 1] >= 0) zc++
    const zcr = (zc * sampleRate) / (2 * buf.length) // high = breathy consonants (s, sh)
    // decimate (box average) -> pre-emphasis -> Hamming window
    let prev = 0
    for (let i = 0; i < n; i++) {
      let s = 0
      for (let j = 0; j < dec; j++) s += buf[i * dec + j]
      s /= dec
      x[i] = (s - 0.97 * prev) * (0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (n - 1)))
      prev = s
    }
    let f1 = 0
    let f2 = 0
    if (level > 0.02) {
      const a = lpc(x, Math.round(fs / 1000) + 3)
      if (a) {
        const pk = formants(a, fs)
        const c1 = pk.find((q) => q[0] >= 220 && q[0] <= 1200)
        if (c1) {
          f1 = c1[0]
          const c2 = pickF2(pk, f1)
          if (c2) f2 = c2[0]
        }
      }
    }
    const ok = f1 > 0 && f2 > 0 && zcr < 3000 && level > 0.02
    this.voiced += ((ok ? 1 : 0) - this.voiced) * (1 - Math.exp(-dt / 0.05))
    if (ok) {
      this.f1 += (f1 - this.f1) * (this.f1 ? 0.5 : 1)
      this.f2 += (f2 - this.f2) * (this.f2 ? 0.5 : 1)
      const d = {} as VowelWeights
      let s = 0
      for (const v of VOWELS) {
        const c = this.centers[v] ?? [BASE[v][0] * this.scale, BASE[v][1] * this.scale]
        const p = Math.log(this.f1 / c[0])
        const q = Math.log(this.f2 / c[1])
        d[v] = Math.exp(-(p * p + q * q) / (2 * 0.2 * 0.2)) + 1e-6
        s += d[v]
      }
      const k = 1 - Math.exp(-dt / 0.05)
      for (const v of VOWELS) this.w[v] += (d[v] / s - this.w[v]) * k
    }
    return this.w
  }
}

/**
 * Mouth shape from vowel weights: how far it opens relative to the voice level, and how wide it gets
 * (-1 narrow/rounded for う・お, +1 wide for い・え).
 */
export function mouthShape(w: VowelWeights) {
  const open = w.a * 1 + w.o * 0.8 + w.e * 0.62 + w.u * 0.42 + w.i * 0.36
  const wide = w.i * 1 + w.e * 0.55 - w.u * 0.9 - w.o * 0.65
  return { open, wide: Math.max(-1, Math.min(1, wide)) }
}
