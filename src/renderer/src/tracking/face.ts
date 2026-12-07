import { FaceLandmarker, FilesetResolver, type FaceLandmarkerResult } from '@mediapipe/tasks-vision'

/** One Euro filter: smooth when still, responsive when moving. */
class OneEuro {
  private x: number | null = null
  private dx = 0
  constructor(private minCutoff = 1.2, private beta = 0.02, private dCutoff = 1) {}
  private a(cutoff: number, dt: number) {
    const tau = 1 / (2 * Math.PI * cutoff)
    return 1 / (1 + tau / dt)
  }
  filter(v: number, dt: number) {
    if (this.x === null) {
      this.x = v
      return v
    }
    const dv = (v - this.x) / dt
    this.dx += this.a(this.dCutoff, dt) * (dv - this.dx)
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dx)
    this.x += this.a(cutoff, dt) * (v - this.x)
    return this.x
  }
}

export interface FaceFrame {
  yaw: number
  pitch: number
  roll: number
  eyeL: number // avatar's viewer-left eye
  eyeR: number
  mouth: number
  smile: number
  bodyX: number
  /** -1..1, > 0 = the avatar's irises go to the viewer's right / down */
  gazeX: number
  gazeY: number
  found: boolean
}

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))

export class FaceTracker {
  private landmarker: FaceLandmarker | null = null
  private stream: MediaStream | null = null
  private raf = 0
  private lastT = 0
  private f = {
    yaw: new OneEuro(1.5, 0.05),
    pitch: new OneEuro(1.5, 0.05),
    roll: new OneEuro(1.5, 0.05),
    eyeL: new OneEuro(3, 0.3),
    eyeR: new OneEuro(3, 0.3),
    mouth: new OneEuro(3, 0.3),
    bodyX: new OneEuro(0.8, 0.02),
    gazeX: new OneEuro(1.5, 0.4),
    gazeY: new OneEuro(1.5, 0.4)
  }
  private zero = { yaw: 0, pitch: 0, roll: 0, x: 0.5 }
  private raw = { yaw: 0, pitch: 0, roll: 0, x: 0.5 }
  mirror = true
  sensitivity = 1
  video: HTMLVideoElement

  constructor(private onFrame: (f: FaceFrame) => void) {
    this.video = document.createElement('video')
    this.video.playsInline = true
    this.video.muted = true
  }

  async start(deviceId?: string) {
    await window.mb.media.askCamera()
    if (!this.landmarker) {
      const base = new URL('./mediapipe/', location.href).toString()
      const fileset = await FilesetResolver.forVisionTasks(base)
      const opts = (delegate: 'GPU' | 'CPU') => ({
        baseOptions: { modelAssetPath: base + 'face_landmarker.task', delegate },
        runningMode: 'VIDEO' as const,
        numFaces: 1,
        outputFaceBlendshapes: true,
        outputFacialTransformationMatrixes: true
      })
      try {
        this.landmarker = await FaceLandmarker.createFromOptions(fileset, opts('GPU'))
      } catch {
        this.landmarker = await FaceLandmarker.createFromOptions(fileset, opts('CPU'))
      }
    }
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: { deviceId: deviceId ? { exact: deviceId } : undefined, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
      audio: false
    })
    this.video.srcObject = this.stream
    await this.video.play()
    this.loop()
  }

  stop() {
    cancelAnimationFrame(this.raf)
    this.raf = 0
    this.stream?.getTracks().forEach((t) => t.stop())
    this.stream = null
    this.video.srcObject = null
  }

  /** Treat the current head pose as "straight ahead". */
  calibrate() {
    this.zero = { ...this.raw }
  }

  private loop = () => {
    this.raf = requestAnimationFrame(this.loop)
    const v = this.video
    if (!this.landmarker || v.readyState < 2) return
    const now = performance.now()
    if (now - this.lastT < 30) return
    const dt = Math.max(0.016, (now - (this.lastT || now - 33)) / 1000)
    this.lastT = now
    let res: FaceLandmarkerResult
    try {
      res = this.landmarker.detectForVideo(v, now)
    } catch {
      return
    }
    this.handle(res, dt)
  }

  private handle(res: FaceLandmarkerResult, dt: number) {
    const m = res.facialTransformationMatrixes?.[0]?.data
    const bs = res.faceBlendshapes?.[0]?.categories
    const lm = res.faceLandmarks?.[0]
    if (!m || !bs || !lm) {
      this.onFrame({ yaw: 0, pitch: 0, roll: 0, eyeL: 1, eyeR: 1, mouth: 0, smile: 0, bodyX: 0, gazeX: 0, gazeY: 0, found: false })
      return
    }
    // column-major 4x4; third column is the face's forward axis in camera space
    const fx = m[8]
    const fy = m[9]
    const fz = m[10]
    const yaw = Math.atan2(fx, fz)
    const pitch = Math.atan2(-fy, Math.hypot(fx, fz))
    const roll = Math.atan2(m[1], m[0])
    let cx = 0
    for (const p of lm) cx += p.x
    cx /= lm.length
    this.raw = { yaw, pitch, roll, x: cx }
    const g = (name: string) => bs.find((c) => c.categoryName === name)?.score ?? 0
    const s = this.mirror ? 1 : -1
    const sens = this.sensitivity
    const deg = Math.PI / 180
    const out: FaceFrame = {
      yaw: this.f.yaw.filter(clamp((s * -(yaw - this.zero.yaw)) / (28 * deg) * sens, -1.3, 1.3), dt),
      pitch: this.f.pitch.filter(clamp((-(pitch - this.zero.pitch) / (20 * deg)) * sens, -1.3, 1.3), dt),
      roll: this.f.roll.filter(clamp((s * -(roll - this.zero.roll)) / (24 * deg) * sens, -1.3, 1.3), dt),
      // mirror: the avatar's viewer-left eye follows the user's right eye
      eyeL: this.f.eyeL.filter(eyeOpen(this.mirror ? g('eyeBlinkRight') : g('eyeBlinkLeft')), dt),
      eyeR: this.f.eyeR.filter(eyeOpen(this.mirror ? g('eyeBlinkLeft') : g('eyeBlinkRight')), dt),
      mouth: this.f.mouth.filter(clamp((g('jawOpen') - 0.04) / 0.42, 0, 1), dt),
      smile: (g('mouthSmileLeft') + g('mouthSmileRight')) / 2,
      bodyX: this.f.bodyX.filter(clamp(s * -(cx - this.zero.x) * 3, -1, 1), dt),
      // blendshapes are named from the user's side: looking to the user's left = left eye out + right eye in.
      // In the mirror the avatar looks to the viewer's left for that; unmirrored, to the viewer's right.
      gazeX: this.f.gazeX.filter(
        clamp((this.mirror ? -1 : 1) * ((g('eyeLookOutLeft') + g('eyeLookInRight') - g('eyeLookInLeft') - g('eyeLookOutRight')) / 2) * 1.8, -1, 1),
        dt
      ),
      gazeY: this.f.gazeY.filter(clamp(((g('eyeLookDownLeft') + g('eyeLookDownRight') - g('eyeLookUpLeft') - g('eyeLookUpRight')) / 2) * 1.6, -1, 1), dt),
      found: true
    }
    this.onFrame(out)
  }
}

function eyeOpen(blink: number) {
  // blendshape blink is ~0.05 open, ~0.6+ closed; snap so blinks read clearly on a 2D model
  const v = 1 - clamp((blink - 0.18) / 0.4, 0, 1)
  return v < 0.25 ? 0 : v > 0.85 ? 1 : v
}
