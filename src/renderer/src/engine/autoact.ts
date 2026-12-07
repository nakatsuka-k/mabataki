// "おまかせ": the character acts on its own — looks around, changes expression, nods, tilts its head and now and then
// talks a little — for streams without a camera and for demos. After the self-acting demo of Keshin2D Unlimited
// (there a fixed script; here random beats, so it never loops visibly).
import type { Animator, MotionName } from './animator'
import type { InputParams } from './types'

interface Beat {
  look?: [number, number]
  expr?: string | null
  motion?: MotionName
  talk?: number
  hold: number
}

const rnd = (a: number, b: number) => a + Math.random() * (b - a)
const pick = <T>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)]

export class AutoActor {
  private t = 0
  private next = 0.6
  private talkUntil = 0
  private exprUntil = 0
  private look: [number, number] = [0, 0]
  private syll = 0
  private syllLen = 0.17
  private amp = 0.7

  constructor(private expressions: () => string[]) {}

  reset() {
    this.t = 0
    this.next = 0.6
    this.talkUntil = 0
    this.exprUntil = 0
    this.look = [0, 0]
  }

  private beat(): Beat {
    const ex = this.expressions()
    const r = Math.random()
    // mostly looking around with small reactions; expressions and talking now and then
    if (r < 0.34) {
      const far = Math.random() < 0.35
      return { look: far ? [pick([-1, 1]) * rnd(0.55, 0.95), rnd(-0.35, 0.25)] : [rnd(-0.3, 0.3), rnd(-0.15, 0.15)], hold: rnd(1.2, 2.8) }
    }
    if (r < 0.5) return { look: [0, 0], hold: rnd(1.4, 3) }
    if (r < 0.66 && ex.length) return { look: [rnd(-0.2, 0.2), rnd(-0.1, 0.05)], expr: pick(ex), hold: rnd(2, 3.4) }
    if (r < 0.78) return { look: [rnd(-0.15, 0.15), 0], talk: rnd(1.1, 2.4), hold: rnd(1.6, 2.8) }
    if (r < 0.88) return { motion: 'nod', hold: rnd(1, 1.8) }
    if (r < 0.96) return { motion: 'tilt', look: [rnd(-0.4, 0.4), rnd(-0.1, 0.1)], hold: rnd(1.6, 2.4) }
    return { motion: Math.random() < 0.5 ? 'hop' : 'wiggle', hold: rnd(1.2, 2) }
  }

  /** Writes the acting into the input; call every frame before the animator steps. */
  step(dt: number, input: InputParams, animator: Animator | null) {
    this.t += dt
    if (this.t >= this.next) {
      const b = this.beat()
      if (b.look) this.look = b.look
      if (b.expr !== undefined) {
        animator?.setExpression(b.expr)
        this.exprUntil = this.t + b.hold
      }
      if (b.motion) {
        if (b.motion === 'hop') {
          animator?.trigger('jump')
        } else animator?.trigger(b.motion)
      }
      if (b.talk) this.talkUntil = this.t + b.talk
      this.next = this.t + b.hold
    }
    if (this.exprUntil && this.t > this.exprUntil) {
      animator?.setExpression(null)
      this.exprUntil = 0
    }
    input.lookX = this.look[0]
    input.lookY = this.look[1]
    input.gazeTracked = true
    // talking: syllables of 0.12-0.22 s with varying vowels
    if (this.t < this.talkUntil) {
      this.syll -= dt
      if (this.syll <= 0) {
        this.syll = this.syllLen = rnd(0.12, 0.22)
        this.amp = rnd(0.5, 0.95)
        input.mouthWide = rnd(-0.8, 0.9)
      }
      input.mouth = Math.sin(Math.PI * (1 - this.syll / this.syllLen)) * this.amp
      input.voice = input.mouth * 0.6
    } else {
      input.mouth = 0
      input.mouthWide = 0
      input.voice = 0
    }
  }
}
