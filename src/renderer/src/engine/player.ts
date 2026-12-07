import { Animator, type MotionName, type Pose } from './animator'
import { transformPoint } from './deform'
import { Renderer, type ViewState } from './renderer'
import { defaultInput, type InputParams, type MbModel } from './types'

export interface PlayerOptions {
  /** Fraction of the viewport the model should fill. */
  fit?: number
  /** Vertical anchor: 'center' or 'bottom' (for streaming overlays). */
  anchor?: 'center' | 'bottom'
}

/** What part of the figure fills the view: all of it, from the waist up (bust shot), or the face. */
export type Framing = 'full' | 'bust' | 'face'

export function loadImageEl(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.decoding = 'async'
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('image load failed: ' + src.slice(0, 64)))
    img.src = src
  })
}

export class Player {
  readonly renderer: Renderer
  animator: Animator | null = null
  model: MbModel | null = null
  input: InputParams = defaultInput()
  view: ViewState = { cx: 0, cy: 0, zoom: 1 }
  userZoom = 1
  userPan = { x: 0, y: 0 }
  paused = false
  lastPose: Pose | null = null
  onFrame: ((pose: Pose, dt: number) => void) | null = null
  /** When set, replaces the animator (used by the OBS stage receiving poses over the network). */
  externalPose: Pose | null = null
  framing: Framing = 'full'
  private raf = 0
  private last = 0
  private opts: Required<PlayerOptions>

  constructor(canvas: HTMLCanvasElement, opts: PlayerOptions = {}) {
    this.renderer = new Renderer(canvas)
    this.opts = { fit: opts.fit ?? 0.9, anchor: opts.anchor ?? 'center' }
  }

  async load(model: MbModel) {
    this.model = model
    await this.renderer.setModel(model, loadImageEl)
    if (this.animator) this.animator.setModel(model)
    else this.animator = new Animator(model, this.input)
    this.animator.rootResolver = (layer, p, pose) => transformPoint(model, layer.group, layer.depth, p.x, p.y, pose, false)
  }

  /** Swap in an edited model. Structural edits (layers/images/physics) rebuild GPU data and physics state. */
  async refresh(model: MbModel, structural = true) {
    this.model = model
    this.renderer.setModelRef(model)
    if (this.animator) this.animator.model = model
    if (!structural) return
    await this.renderer.syncModel(model, loadImageEl)
    this.animator?.resetPhysics()
  }

  trigger(m: MotionName) {
    this.animator?.trigger(m)
  }

  start() {
    if (this.raf) return
    this.last = performance.now()
    const tick = (now: number) => {
      this.raf = requestAnimationFrame(tick)
      const dt = Math.min(0.05, (now - this.last) / 1000)
      this.last = now
      this.frame(dt)
    }
    this.raf = requestAnimationFrame(tick)
  }

  stop() {
    cancelAnimationFrame(this.raf)
    this.raf = 0
  }

  private fitView() {
    const m = this.model
    const c = this.renderer.canvas
    if (!m) return
    const cw = c.clientWidth || 1
    const ch = c.clientHeight || 1
    // the region to frame, in model pixels
    const r = m.rig
    const lowerH = r.faceRadius.y / 1.1
    const chin = r.eyeLine + lowerH
    let x0 = 0
    let x1 = m.width
    let y0 = 0
    let y1 = m.height
    if (this.framing !== 'full') {
      y0 = Math.max(0, r.faceCenter.y - r.faceRadius.y * 2.0)
      if (this.framing === 'face') {
        y1 = Math.min(m.height, chin + lowerH * 1.4)
        x0 = r.faceCenter.x - r.faceRadius.x * 2.6
        x1 = r.faceCenter.x + r.faceRadius.x * 2.6
      } else {
        y1 = Math.min(m.height, r.plant ? r.hip.y + lowerH * 0.8 : chin + lowerH * 3.6)
        x0 = Math.max(0, r.faceCenter.x - r.faceRadius.x * 4.2)
        x1 = Math.min(m.width, r.faceCenter.x + r.faceRadius.x * 4.2)
      }
    }
    const fw = x1 - x0
    const fh = y1 - y0
    const base = Math.min((cw * this.opts.fit) / fw, (ch * this.opts.fit) / fh)
    const zoom = base * this.userZoom
    let cy = (y0 + y1) / 2
    // on a stream the figure stands on the bottom edge (a bust shot is cut off there, like a webcam picture)
    if (this.opts.anchor === 'bottom') cy = (this.framing === 'full' ? m.height : y1) - ch / 2 / zoom
    this.view = { cx: (x0 + x1) / 2 - this.userPan.x / zoom, cy: cy - this.userPan.y / zoom, zoom }
  }

  frame(dt: number) {
    if (!this.model || !this.animator) return
    this.fitView()
    let pose: Pose
    if (this.externalPose) pose = this.externalPose
    else if (this.paused && this.lastPose) pose = this.lastPose
    else pose = this.animator.step(dt)
    this.lastPose = pose
    this.renderer.render(pose, this.view)
    this.onFrame?.(pose, dt)
  }

  /** Zooms keeping the model point under (px, py) in place (the canvas centre when omitted). */
  zoomAt(userZoom: number, px?: number, py?: number) {
    const c = this.renderer.canvas
    if (!this.model) return
    const x = px ?? c.clientWidth / 2
    const y = py ?? c.clientHeight / 2
    this.fitView()
    const m = this.toModel(x, y)
    this.userZoom = userZoom
    this.fitView()
    const s = this.toScreen(m.x, m.y)
    this.userPan.x += x - s.x
    this.userPan.y += y - s.y
    this.fitView()
  }

  /** Close-up of the face, for checking eyes, mouth and expressions. */
  focusFace(userZoom = 2.6) {
    const c = this.renderer.canvas
    if (!this.model) return
    this.userZoom = userZoom
    this.fitView()
    const f = this.model.rig.faceCenter
    const s = this.toScreen(f.x, f.y)
    this.userPan.x += c.clientWidth / 2 - s.x
    this.userPan.y += c.clientHeight * 0.45 - s.y
    this.fitView()
  }

  /** Converts a canvas-relative CSS point into model coordinates. */
  toModel(px: number, py: number) {
    const c = this.renderer.canvas
    return {
      x: (px - c.clientWidth / 2) / this.view.zoom + this.view.cx,
      y: (py - c.clientHeight / 2) / this.view.zoom + this.view.cy
    }
  }

  toScreen(x: number, y: number) {
    const c = this.renderer.canvas
    return {
      x: (x - this.view.cx) * this.view.zoom + c.clientWidth / 2,
      y: (y - this.view.cy) * this.view.zoom + c.clientHeight / 2
    }
  }

  destroy() {
    this.stop()
    this.renderer.disposeModel()
  }
}
