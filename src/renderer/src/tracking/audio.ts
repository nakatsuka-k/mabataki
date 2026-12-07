/** Microphone level -> mouth openness + "voice" activity for hops. */
export class VoiceMeter {
  private ctx: AudioContext | null = null
  private stream: MediaStream | null = null
  private analyser: AnalyserNode | null = null
  private buf = new Float32Array(1024)
  level = 0
  gate = 0.12
  gain = 1

  async start(deviceId?: string) {
    await window.mb.media.askMic()
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: deviceId ? { exact: deviceId } : undefined, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    })
    this.ctx = new AudioContext()
    const src = this.ctx.createMediaStreamSource(this.stream)
    this.analyser = this.ctx.createAnalyser()
    this.analyser.fftSize = 1024
    src.connect(this.analyser)
  }

  stop() {
    this.stream?.getTracks().forEach((t) => t.stop())
    this.ctx?.close()
    this.ctx = null
    this.analyser = null
    this.stream = null
    this.level = 0
  }

  /** Call once per frame. Returns { level (0..1 meter), mouth (0..1) }. */
  sample(dt: number) {
    if (!this.analyser) return { level: 0, mouth: 0 }
    this.analyser.getFloatTimeDomainData(this.buf)
    let sum = 0
    for (let i = 0; i < this.buf.length; i++) sum += this.buf[i] * this.buf[i]
    const rms = Math.sqrt(sum / this.buf.length)
    const db = 20 * Math.log10(rms + 1e-6)
    const v = Math.min(1, Math.max(0, ((db + 58) / 40) * this.gain))
    const k = v > this.level ? 1 - Math.exp(-dt * 40) : 1 - Math.exp(-dt * 10)
    this.level += (v - this.level) * k
    const mouth = Math.min(1, Math.max(0, (this.level - this.gate) / Math.max(0.05, 0.6 - this.gate)))
    return { level: this.level, mouth }
  }
}
