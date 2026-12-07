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
    const base = Math.min((cw * this.opts.fit) / m.width, (ch * this.opts.fit) / m.height)
    const zoom = base * this.userZoom
    let cy = m.height / 2
    if (this.opts.anchor === 'bottom') cy = m.height - ch / 2 / zoom
    this.view = { cx: m.width / 2 - this.userPan.x / zoom, cy: cy - this.userPan.y / zoom, zoom }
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
