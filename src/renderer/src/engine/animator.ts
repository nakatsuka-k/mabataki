import type { InputParams, MbLayer, MbModel, Vec2 } from './types'

export type MotionName = 'jump' | 'hop' | 'nod' | 'shake' | 'tilt' | 'wiggle' | 'surprise' | 'nodSmall'

export interface Pose {
  yaw: number
  pitch: number
  roll: number // radians
  eyeL: number
  eyeR: number
  mouth: number
  mouthWide: number
  /** -1..1, > 0 irises to the viewer's right / down */
  gazeX: number
  gazeY: number
  bodyRoll: number // radians
  bodyX: number // px
  breath: number // -1..1
  lift: number // px, up positive
  squash: number // >0 wide/short, <0 tall/thin
  expressions: Record<string, number>
  /** Per physics layer: per chain: displacement of 3 nodes (world px). */
  hair: Record<string, Vec2[][]>
  /** Per hair-lock layer: [root swing angle, tip swing angle] in radians (> 0 = tip swings to the viewer's left). */
  clumps?: Record<string, [number, number]>
  /** Arm turn about the shoulder, [viewer's left arm, right arm], radians (> 0 = hand to the viewer's left). */
  arms?: [number, number]
  /** Extra forearm turn about the elbow (rigid arm pieces), same order and sign as `arms`. */
  arms2?: [number, number]
  /** Per wing / tail layer: turn about its root, radians. */
  swings?: Record<string, number>
}

interface Spring2 {
  p: Vec2[]
  v: Vec2[]
}

interface ActiveMotion {
  name: MotionName
  t: number
}

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))
const smooth = (a: number, b: number, t: number) => {
  const x = clamp((t - a) / (b - a), 0, 1)
  return x * x * (3 - 2 * x)
}

/** Deterministic value noise so idle motion never looks like a plain sine. */
function noise1(t: number, seed: number) {
  const i = Math.floor(t)
  const f = t - i
  const h = (n: number) => {
    const s = Math.sin((n + seed * 57.13) * 127.1) * 43758.5453
    return s - Math.floor(s)
  }
  const u = f * f * (3 - 2 * f)
  return (h(i) * (1 - u) + h(i + 1) * u) * 2 - 1
}

export class Animator {
  model: MbModel
  time = 0
  input: InputParams
  /** When true the eyes come from tracking; otherwise auto-blink. */
  trackedEyes = false
  trackedHead = false
  autoIdle = true
  hopping = false
  expressionTarget: Record<string, number> = {}

  private expr: Record<string, number> = {}
  private motions: ActiveMotion[] = []
  private lift = 0
  private liftV = 0
  private squash = 0
  private squashV = 0
  private crouch = 0 // pending jump anticipation timer
  private pendingJump = 0
  private blinkT = 0
  private nextBlink = 2
  private blinkDouble = false
  private springs = new Map<string, Spring2[]>()
  private prevRoot = new Map<string, Vec2[]>()
  // hair locks: angle, angular velocity, tip angle, tip velocity, last root position and velocity
  private locks = new Map<string, { a: number; v: number; a2: number; v2: number; px: number; py: number; vx: number; vy: number; seen: boolean }>()
  private voiceWasQuiet = true
  private quietTime = 0
  private smoothed = { yaw: 0, pitch: 0, roll: 0, mouth: 0, mouthWide: 0, eyeL: 1, eyeR: 1, bodyX: 0, gazeX: 0, gazeY: 0 }
  // idle eye darts (saccades): a fixation target that jumps every 0.6-3 s, plus a small drift
  private dart = { x: 0, y: 0, next: 1.5 }
  // look-at: head target (delayed), head position and velocity of a critically damped spring, last look target
  private att = { tx: 0, ty: 0, hx: 0, hy: 0, vx: 0, vy: 0, lx: 0, ly: 0, pend: [] as { t: number; x: number; y: number }[], on: false }
  // talking: voice envelope and time since the voice was last quiet
  private talk = { env: 0, quiet: 1 }

  constructor(model: MbModel, input: InputParams) {
    this.model = model
    this.input = input
    this.resetPhysics()
  }

  // arms: pendulums hanging from the shoulders, in world angle (the body's own lean is taken out for the layer)
  private armS = { ph: [0, 0], v: [0, 0], sx: [] as number[], liftV: 0, f: [0, 0], fv: [0, 0], sp: 0, spv: 0 }

  private stepArms(dt: number, pose: Pose) {
    const rig = this.model.rig
    const amt = rig.arms ?? 1
    const arms = this.model.layers.filter((l) => l.arm && l.arm.swing !== false)
    if (!arms.length || amt <= 0 || dt <= 0) return
    const a = this.armS
    const L = Math.max(40, ...arms.map((l) => Math.hypot(l.arm!.hand.x - l.arm!.shoulder.x, l.arm!.hand.y - l.arm!.shoulder.y)))
    const sy = Math.min(...arms.map((l) => l.arm!.shoulder.y))
    // where the shoulders are: the body's sideways motion plus its lean about the hip
    const sx = pose.bodyX + Math.sin(pose.bodyRoll) * (rig.hip.y - sy)
    a.sx.push(sx)
    if (a.sx.length > 3) a.sx.shift()
    const ax = a.sx.length === 3 ? (a.sx[2] - 2 * a.sx[1] + a.sx[0]) / (dt * dt) : 0
    // a hanging arm hardly swings from going up and down: only the landing opens the arms a touch, through a soft
    // spring (a direct offset snapped them out on every hop); plus a trace of breathing
    const k3 = (2 * Math.PI * 1.6) ** 2
    a.spv += (k3 * (clamp(pose.squash, 0, 0.25) * 0.12 - a.sp) - 2 * 0.6 * Math.sqrt(k3) * a.spv) * dt
    a.sp += a.spv * dt
    const out = clamp(a.sp, -0.01, 0.035) + 0.004 * pose.breath
    const res: [number, number] = [0, 0]
    for (let s = 0; s < 2; s++) {
      const k = (2 * Math.PI * (1.15 + s * 0.08)) ** 2
      const c = 2 * 0.22 * Math.sqrt(k)
      const acc = -k * a.ph[s] - c * a.v[s] + clamp(ax / L, -60, 60)
      a.v[s] += acc * dt
      a.ph[s] = clamp(a.ph[s] + a.v[s] * dt, -0.3, 0.3)
      // the forearm hangs from the elbow: it lags behind the upper arm's swing a little
      const k2 = (2 * Math.PI * 1.7) ** 2
      a.fv[s] += (-k2 * a.f[s] - 2 * 0.25 * Math.sqrt(k2) * a.fv[s] - acc * 0.45) * dt
      a.f[s] = clamp(a.f[s] + a.fv[s] * dt, -0.25, 0.25)
      // the layer follows the body's lean already: the hanging arm keeps its world angle
      const rel = a.ph[s] - pose.bodyRoll * 0.85
      res[s] = (rel + (s === 0 ? out : -out)) * amt
    }
    pose.arms = res
    pose.arms2 = [a.f[0] * amt, a.f[1] * amt]
  }

  // wings flap gently (more while in the air), tails sway and lag behind the body's sideways motion
  private swingS = { v: 0, a: 0, prevX: 0 }
  private stepSwings(dt: number, pose: Pose) {
    const ls = this.model.layers.filter((l) => l.swing)
    if (!ls.length || dt <= 0) return
    const t = this.time
    const air = pose.lift > 1 ? 1 : 0
    const S = this.swingS
    const vx = (pose.bodyX - S.prevX) / dt
    S.prevX = pose.bodyX
    const k = (2 * Math.PI * 0.9) ** 2
    S.v += (-k * S.a - 2 * 0.3 * Math.sqrt(k) * S.v - clamp(vx, -400, 400) * 0.02) * dt
    S.a = clamp(S.a + S.v * dt, -0.4, 0.4)
    const out: Record<string, number> = {}
    for (const l of ls) {
      if (l.swing!.kind === 'wing') {
        const f = air ? 3.2 : 0.55
        const amp = air ? 0.22 : 0.05
        const flap = amp * (0.5 + 0.5 * Math.sin(t * 2 * Math.PI * f))
        // opening = the tip goes up and out: the left wing turns clockwise, the right one counter-clockwise
        out[l.id] = (l.side === 'R' ? -1 : 1) * flap - pose.bodyRoll * 0.3
      } else out[l.id] = 0.1 * Math.sin(t * 2 * Math.PI * 0.35) + 0.04 * Math.sin(t * 2 * Math.PI * 0.9 + 1) + S.a - pose.bodyRoll * 0.5
    }
    pose.swings = out
  }

  setModel(model: MbModel) {
    this.model = model
    this.resetPhysics()
  }

  resetPhysics() {
    this.springs.clear()
    this.prevRoot.clear()
    this.locks.clear()
    for (const l of this.model.layers) {
      if (!l.physics) continue
      this.springs.set(
        l.id,
        l.physics.chains.map(() => ({
          p: [0, 1, 2].map(() => ({ x: 0, y: 0 })),
          v: [0, 1, 2].map(() => ({ x: 0, y: 0 }))
        }))
      )
    }
  }

  trigger(name: MotionName) {
    if (name === 'hop') {
      this.hopping = !this.hopping
      if (this.hopping && this.lift <= 0.01) this.queueJump(0.55)
      return
    }
    if (name === 'jump') {
      this.queueJump(1)
      return
    }
    this.motions = this.motions.filter((m) => m.name !== name)
    this.motions.push({ name, t: 0 })
  }

  setExpression(name: string | null) {
    const cur = Object.entries(this.expressionTarget).find(([, v]) => v > 0)?.[0] ?? null
    for (const k of Object.keys(this.expressionTarget)) this.expressionTarget[k] = 0
    if (name) this.expressionTarget[name] = 1
    // swap the eyes while they are shut: a blink hides the cross-fade between two drawings of the eyes
    if (cur !== name && !this.trackedEyes && this.blinkT < this.nextBlink) this.blinkT = this.nextBlink
  }

  private queueJump(strength: number) {
    if (this.lift > 1 || this.pendingJump > 0) return
    this.pendingJump = strength
    this.crouch = 0.075
  }

  step(dt: number): Pose {
    dt = Math.min(dt, 1 / 20)
    this.time += dt
    const t = this.time
    const { rig, height: H } = this.model
    const inp = this.input

    // --- Smooth inputs (tracker already filters; this removes frame jitter) ---
    const k = 1 - Math.exp(-dt * 18)
    const s = this.smoothed
    s.yaw += (inp.yaw - s.yaw) * k
    s.pitch += (inp.pitch - s.pitch) * k
    s.roll += (inp.roll - s.roll) * k
    s.bodyX += (inp.bodyX - s.bodyX) * k
    s.mouth += (inp.mouth - s.mouth) * (1 - Math.exp(-dt * 30))
    s.mouthWide += ((inp.mouthWide ?? 0) - s.mouthWide) * (1 - Math.exp(-dt * 18))
    s.eyeL += (inp.eyeL - s.eyeL) * (1 - Math.exp(-dt * 40))
    s.eyeR += (inp.eyeR - s.eyeR) * (1 - Math.exp(-dt * 40))

    // --- Gaze: eyes jump fast (saccades ~40 ms), then hold; idle darts when nothing drives them ---
    let gx = inp.gazeX ?? 0
    let gy = inp.gazeY ?? 0
    if (!inp.gazeTracked && this.autoIdle) {
      const d = this.dart
      d.next -= dt
      if (d.next <= 0) {
        // mostly back near the centre, sometimes a glance to the side; leads the head's idle turn a little
        // calm by default: long fixations near the centre, an occasional short glance
        const glance = Math.random() < 0.18
        d.x = glance ? (Math.random() < 0.5 ? -1 : 1) * (0.45 + Math.random() * 0.35) : (Math.random() - 0.5) * 0.25
        d.y = glance ? (Math.random() - 0.5) * 0.35 : (Math.random() - 0.5) * 0.12
        d.next = glance ? 0.6 + Math.random() * 0.8 : 1.6 + Math.random() * 3
      }
      gx = clamp(gx + d.x * rig.idle.motion, -1, 1)
      gy = clamp(gy + d.y * rig.idle.motion, -1, 1)
    }
    // --- Look-at: eyes first, head after (pointer, auto acting) ---
    let lookYaw = 0
    let lookPitch = 0
    const looking = inp.lookX !== undefined && !this.trackedHead
    if (looking) {
      const a = this.att
      const lx = clamp(inp.lookX ?? 0, -1, 1)
      const ly = clamp(inp.lookY ?? 0, -1, 1)
      // a big jump of attention: blink while the eyes travel (the eyes shut on long saccades)
      if (a.on && Math.hypot(lx - a.lx, ly - a.ly) > 0.45 && !this.trackedEyes && this.blinkT < this.nextBlink - 0.2) this.blinkT = this.nextBlink
      if (!a.on || Math.hypot(lx - a.lx, ly - a.ly) > 0.02) a.pend.push({ t: t + 0.09, x: lx * 0.62, y: ly * 0.55 })
      a.lx = lx
      a.ly = ly
      a.on = true
      while (a.pend.length && a.pend[0].t <= t) {
        const p = a.pend.shift()!
        a.tx = p.x
        a.ty = p.y
      }
      // critically damped: starts briskly, settles without overshoot (~0.35 s)
      const w = 11
      a.vx += (w * w * (a.tx - a.hx) - 2 * w * a.vx) * dt
      a.vy += (w * w * (a.ty - a.hy) - 2 * w * a.vy) * dt
      a.hx += a.vx * dt
      a.hy += a.vy * dt
      lookYaw = a.hx
      lookPitch = a.hy
      // the eyes cover what the head has not turned yet
      gx = clamp((lx - a.hx) * 1.35, -1, 1)
      gy = clamp((ly - a.hy) * 1.2, -1, 1)
    } else this.att.on = false
    const kg = 1 - Math.exp(-dt * (inp.gazeTracked || looking ? 30 : 45))
    s.gazeX += (gx - s.gazeX) * kg
    s.gazeY += (gy - s.gazeY) * kg

    // --- Idle motion ---
    const idle = this.autoIdle ? rig.idle.motion * (this.trackedHead ? 0.25 : 1) : 0
    const idleK = looking ? 0.45 : 1
    let yaw = (looking ? lookYaw : s.yaw) + idle * idleK * 0.16 * noise1(t * 0.35, 1)
    let pitch = (looking ? lookPitch : s.pitch) + idle * idleK * 0.1 * noise1(t * 0.3, 2)
    // turning to look also tilts the head a little the same way
    let rollN = s.roll + (looking ? lookYaw * 0.22 : 0) + idle * 0.18 * noise1(t * 0.27, 3)
    let bodyRollN = idle * 0.5 * noise1(t * 0.22, 4) + s.roll * rig.body.follow
    let bodyX = s.bodyX * rig.faceRadius.x * 0.4

    // --- Motions ---
    let extraLiftSquash = 0
    for (const m of this.motions) {
      m.t += dt
      const p = m.t
      switch (m.name) {
        case 'nod': {
          const d = 0.9
          const e = 1 - smooth(0, d, p)
          pitch += Math.sin(p * Math.PI * 2 * 2.2) * 0.55 * e
          break
        }
        case 'shake': {
          const d = 1.0
          const e = 1 - smooth(0, d, p)
          yaw += Math.sin(p * Math.PI * 2 * 2.5) * 0.6 * e
          break
        }
        case 'tilt': {
          const env = smooth(0, 0.25, p) * (1 - smooth(1.4, 1.8, p))
          rollN += 0.85 * env
          yaw += 0.2 * env
          break
        }
        case 'wiggle': {
          const e = 1 - smooth(0.2, 1.6, p)
          bodyRollN += Math.sin(p * Math.PI * 2 * 2.6) * 1.4 * e
          rollN += Math.sin(p * Math.PI * 2 * 2.6 + 0.6) * 0.6 * e
          break
        }
        case 'nodSmall': {
          // one short nod at the start of a phrase
          const env = Math.sin(Math.PI * clamp(p / 0.32, 0, 1))
          pitch += 0.16 * env
          break
        }
        case 'surprise': {
          const env = smooth(0, 0.08, p) * (1 - smooth(0.5, 0.9, p))
          extraLiftSquash -= 0.06 * env
          pitch -= 0.25 * env
          if (p < 0.02) this.queueJump(0.35)
          break
        }
      }
    }
    this.motions = this.motions.filter((m) => m.t < 2)

    // --- Talking: the head moves with the voice, a small nod where a phrase starts ---
    {
      const v = Math.max(inp.voice, s.mouth * 0.8)
      const tk = this.talk
      tk.env += (v - tk.env) * (1 - Math.exp(-dt * (v > tk.env ? 14 : 4)))
      if (v < 0.12) tk.quiet += dt
      else {
        if (tk.quiet > 0.45 && !this.motions.some((m) => m.name === 'nodSmall')) this.motions.push({ name: 'nodSmall', t: 0 })
        tk.quiet = 0
      }
      const e = clamp(tk.env * 1.6, 0, 1) * rig.idle.motion
      pitch += e * 0.06 * noise1(t * 2.3, 21)
      yaw += e * 0.05 * noise1(t * 1.7, 22)
      rollN += e * 0.08 * noise1(t * 1.3, 23)
    }

    // --- Voice hop (PNGTuber style) ---
    if (rig.voiceHop > 0) {
      const loud = inp.voice > 0.18
      if (!loud) this.quietTime += dt
      if (loud && this.voiceWasQuiet && this.quietTime > 0.12) {
        this.queueJump(0.28 * rig.voiceHop)
        this.quietTime = 0
      }
      this.voiceWasQuiet = !loud
    }

    // --- Jump / bounce dynamics ---
    const g = 3.4 * H
    const jumpH = 0.075 * H * rig.bounce.height
    if (this.crouch > 0) {
      this.crouch -= dt
      this.squashV += 9 * dt * 60 * 0.02
      if (this.crouch <= 0 && this.pendingJump > 0) {
        this.liftV = Math.sqrt(2 * g * jumpH * this.pendingJump)
        this.pendingJump = 0
      }
    }
    if (this.lift > 0 || this.liftV > 0) {
      this.liftV -= g * dt
      this.lift += this.liftV * dt
      if (this.lift <= 0) {
        const impact = Math.min(1, -this.liftV / Math.sqrt(2 * g * jumpH))
        this.lift = 0
        this.liftV = 0
        this.squashV += 2.4 * impact * rig.bounce.squash
        if (this.hopping) this.queueJump(0.55)
      }
    }
    // squash spring
    const ks = 320
    const cs = 15
    this.squashV += (-ks * this.squash - cs * this.squashV) * dt
    this.squash += this.squashV * dt
    const stretch = this.lift > 0 ? clamp(this.liftV / Math.sqrt(2 * g * jumpH + 1), -1, 1) * 0.05 : 0
    const squash = clamp((this.squash - stretch + extraLiftSquash) * rig.bounce.squash, -0.18, 0.22)

    // --- Blink ---
    let eyeL = s.eyeL
    let eyeR = s.eyeR
    if (!this.trackedEyes) {
      this.blinkT += dt
      if (this.blinkT > this.nextBlink) {
        const bt = this.blinkT - this.nextBlink
        // closing speeds up, opening slows down (lids fall quickly and lift more gently)
        const close = 0.075
        const open = 0.14
        let v = 1
        if (bt < close) v = 1 - (bt / close) ** 2
        else if (bt < close + 0.03) v = 0
        else if (bt < close + 0.03 + open) v = 1 - (1 - (bt - close - 0.03) / open) ** 2
        else {
          v = 1
          if (this.blinkDouble) {
            this.blinkDouble = false
            this.nextBlink = this.blinkT + 0.12
          } else {
            this.blinkT = 0
            this.nextBlink = rig.idle.blinkMin + Math.random() * (rig.idle.blinkMax - rig.idle.blinkMin)
            this.blinkDouble = Math.random() < 0.18
          }
        }
        eyeL = Math.min(eyeL, v)
        eyeR = Math.min(eyeR, v)
      }
    }

    // --- Expressions ---
    for (const e of this.model.expressions) {
      const target = this.expressionTarget[e.name] ?? 0
      const cur = this.expr[e.name] ?? 0
      this.expr[e.name] = cur + (target - cur) * (1 - Math.exp(-dt * 22))
    }

    const breath = Math.sin(t * Math.PI * 2 * 0.24 * rig.breath.speed)

    // turning, nodding and tilting all the way at once pulls a 2D head apart (neck and collar split): the combined
    // amount is limited softly, so each one alone still reaches its full range
    {
      const y0 = clamp(yaw, -1.2, 1.2)
      const p0 = clamp(pitch, -1.2, 1.2)
      const r0 = clamp(rollN, -1.3, 1.3) / 1.3
      const m = Math.hypot(y0, p0, r0 * 0.8)
      const lim = 1.25
      const k = m > 0.9 ? (0.9 + (lim - 0.9) * Math.tanh((m - 0.9) / (lim - 0.9))) / m : 1
      const one = Math.max(Math.abs(y0), Math.abs(p0), Math.abs(r0))
      const kk = Math.max(k, Math.min(1, one / Math.max(m, 1e-6)))
      yaw = y0 * kk
      pitch = p0 * kk
      rollN = r0 * 1.3 * kk
    }

    const pose: Pose = {
      yaw: yaw * rig.head.yaw,
      pitch: pitch * rig.head.pitch,
      roll: (rollN * rig.head.roll * Math.PI) / 180,
      eyeL: clamp(eyeL, 0, 1),
      eyeR: clamp(eyeR, 0, 1),
      mouth: clamp(s.mouth, 0, 1),
      mouthWide: clamp(s.mouthWide, -1, 1),
      gazeX: clamp(s.gazeX, -1, 1),
      gazeY: clamp(s.gazeY, -1, 1),
      bodyRoll: (clamp(bodyRollN, -2, 2) * 2.2 * rig.body.sway * Math.PI) / 180,
      bodyX,
      breath: breath * rig.breath.amount,
      lift: this.lift,
      squash,
      expressions: { ...this.expr },
      hair: {},
      clumps: {}
    }
    this.stepHair(dt, pose)
    this.stepLocks(dt, pose)
    this.stepArms(dt, pose)
    this.stepSwings(dt, pose)
    return pose
  }

  /** Root positions of chains after body/head transforms; supplied by the deformer. */
  rootResolver: ((layer: MbLayer, p: Vec2, pose: Pose) => Vec2) | null = null

  /**
   * Hair locks as two-stage pendulums (root swing + a lagging tip), driven by how the lock's root accelerates and by
   * gravity when the head tilts. Angles, not point offsets, so a lock never stretches or wobbles like rubber.
   */
  private stepLocks(dt: number, pose: Pose) {
    if (!this.rootResolver) return
    const rig = this.model.rig
    const H = this.model.height
    for (const l of this.model.layers) {
      const c = l.clump
      if (!c || c.kind === 'base') continue
      let s = this.locks.get(l.id)
      if (!s) {
        s = { a: 0, v: 0, a2: 0, v2: 0, px: 0, py: 0, vx: 0, vy: 0, seen: false }
        this.locks.set(l.id, s)
      }
      const root = this.rootResolver(l, c.root, pose)
      const len = Math.max(30, Math.hypot(c.tip.x - c.root.x, c.tip.y - c.root.y))
      let ax = 0
      if (s.seen && dt > 0) {
        const vx = (root.x - s.px) / dt
        ax = clamp((vx - s.vx) / dt, -H * 40, H * 40)
        s.vx = vx
      }
      s.px = root.x
      s.py = root.y
      s.seen = true
      // longer locks are slower; bangs are short and springy, long back hair heavy (about 0.9 .. 2.6 Hz)
      const f = clamp(1.25 * Math.sqrt((H * 0.25) / len), 0.9, 2.6) * (0.6 + 0.8 * rig.hair.stiffness) * (c.k ?? 1)
      const k = (2 * Math.PI * f) ** 2
      const zeta = 0.32 + 0.5 * clamp(rig.hair.damping, 0, 1) // one visible overshoot, settles within a second
      const amt = rig.hair.amount * (c.kind === 'bangs' ? 0.55 : c.kind === 'side' ? 0.9 : 1)
      // hanging straight down while the head tilts means swinging against the tilt (bangs hardly hang)
      const hang = c.kind === 'bangs' ? 0.15 : c.kind === 'side' ? 0.55 : 0.75
      const target = -pose.roll * hang
      const wind = rig.hair.wind * 0.025 * noise1(this.time * 0.5 + c.root.x * 0.01, 7)
      const sdt = Math.min(dt, 1 / 30) / 2
      for (let it = 0; it < 2; it++) {
        const acc = -k * (s.a - target - wind) - 2 * zeta * Math.sqrt(k) * s.v + (ax / len) * 0.9 * amt
        s.v += acc * sdt
        s.a = clamp(s.a + s.v * sdt, -0.7, 0.7)
        // the tip follows the root swing a little late and a little further
        const k2 = k * 2.4
        const acc2 = -k2 * (s.a2 - s.a * 1.15) - 2 * 0.5 * Math.sqrt(k2) * s.v2 + (ax / len) * 0.5 * amt
        s.v2 += acc2 * sdt
        s.a2 = clamp(s.a2 + s.v2 * sdt, -0.8, 0.8)
      }
      pose.clumps![l.id] = [s.a, s.a2]
    }
  }

  private stepHair(dt: number, pose: Pose) {
    const rig = this.model.rig
    const H = this.model.height
    for (const l of this.model.layers) {
      if (!l.physics || !this.rootResolver) continue
      const springs = this.springs.get(l.id)
      if (!springs) continue
      const prevs = this.prevRoot.get(l.id) ?? []
      const out: Vec2[][] = []
      l.physics.chains.forEach((c, ci) => {
        const sp = springs[ci]
        const root = this.rootResolver!(l, c.root, pose)
        const prev = prevs[ci] ?? root
        // Root velocity drives the springs in the opposite direction (inertia).
        const rv = { x: (root.x - prev.x) / Math.max(dt, 1e-4), y: (root.y - prev.y) / Math.max(dt, 1e-4) }
        prevs[ci] = root
        // longer hair is heavier: lower natural frequency
        const heavy = Math.sqrt(clamp(H * 0.25 / Math.max(20, c.length), 0.35, 1.6))
        const stiff = (0.25 + 1.5 * l.physics!.stiffness * rig.hair.stiffness * 2) * 60 * heavy * (c.k ?? 1)
        // damping ratio 0.3..0.8 (default ~0.55; measured on the coupled 3-node chain): one visible overshoot (~15%) after a jump, then it settles in under a second, like something with weight
        const zeta = 0.3 + 0.5 * clamp(l.physics!.damping * rig.hair.damping * 2, 0, 1)
        const amt = l.physics!.amount * rig.hair.amount
        // per-lock chains swing less far: neighbouring locks fanning out wide read as a second head of hair
        const limit = c.length * (c.width ? 0.09 : 0.22)
        const out3: Vec2[] = []
        for (let i = 0; i < 3; i++) {
          const f = (i + 1) / 3
          const k = stiff * (1.3 - f * 0.75)
          const damp = 2 * zeta * Math.sqrt(k)
          const p = sp.p[i]
          const v = sp.v[i]
          const wind =
            rig.hair.wind * H * 0.004 * (noise1(this.time * 0.6 + ci * 3.1, 9) + 0.6 * noise1(this.time * 1.7 + i, 11)) * f
          // acceleration: spring back to rest + inertia from root movement + lag behind previous node
          const prevNode = i > 0 ? sp.p[i - 1] : { x: 0, y: 0 }
          const ax = -k * (p.x - prevNode.x * 0.6) - damp * v.x - rv.x * 6 * amt * f + wind * k
          const ay = -k * 1.2 * (p.y - prevNode.y * 0.6) - damp * v.y - rv.y * 3.2 * amt * f
          v.x += ax * dt
          v.y += ay * dt
          p.x = clamp(p.x + v.x * dt, -limit, limit)
          p.y = clamp(p.y + v.y * dt, -limit * 0.5, limit * 0.5)
          out3.push({ x: p.x * amt, y: p.y * amt })
        }
        out.push(out3)
      })
      this.prevRoot.set(l.id, prevs)
      pose.hair[l.id] = out
    }
  }
}
