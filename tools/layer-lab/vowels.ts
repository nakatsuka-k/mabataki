import { readFileSync, readdirSync } from 'node:fs'
import { VowelEstimator, VOWELS } from '../../src/renderer/src/tracking/vowel.ts'
// WAVs: <voice>_<a|i|u|e|o>.wav, e.g. from macOS: say -v Kyoko -o a.aiff あーーー && afconvert -f WAVE -d LEI16@44100 -c 1 a.aiff Kyoko_a.wav
const dir = process.argv[2] ?? 'cases/vowels'
const voices = [...new Set(readdirSync(dir).filter((f) => f.endsWith('.wav')).map((f) => f.split('_')[0]))]
let ok = 0, tot = 0
for (const voice of voices) {
  const row: string[] = []
  for (const v of VOWELS) {
    const b = readFileSync(`${dir}/${voice}_${v}.wav`)
    const data = b.subarray(b.indexOf('data') + 8)
    const s = new Float32Array(data.length / 2)
    for (let i = 0; i < s.length; i++) s[i] = data.readInt16LE(i * 2) / 32768
    const est = new VowelEstimator()
    const N = 2048
    // middle 60% of the sound, hop 512 at 44.1k (~ every frame)
    const votes: Record<string, number> = {}
    for (let st = Math.floor(s.length * 0.25); st + N < s.length * 0.85; st += 512) {
      const buf = s.subarray(st, st + N)
      let e = 0; for (const q of buf) e += q * q
      const rms = Math.sqrt(e / N)
      const w = est.update(buf, 44100, Math.min(1, rms * 8), 1 / 60)
      const best = VOWELS.reduce((p, q) => (w[q] > w[p] ? q : p))
      votes[best] = (votes[best] ?? 0) + 1
    }
    const top = Object.entries(votes).sort((p, q) => q[1] - p[1])[0]?.[0] ?? '-'
    tot++; if (top === v) ok++
    row.push(`${v}->${top}`)
  }
  console.log(voice.padEnd(8), row.join(' '))
}
console.log(`accuracy ${ok}/${tot}`)
