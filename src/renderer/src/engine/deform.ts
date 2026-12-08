import type { Pose } from './animator'
import type { MbLayer, MbModel, Vec2 } from './types'

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))
const smooth = (a: number, b: number, t: number) => {
  const x = clamp((t - a) / (b - a), 0, 1)
  return x * x * (3 - 2 * x)
}
const lerp = (a: number, b: number, t: number) => a + (b - a) * t

export interface Mesh {
  cols: number
  rows: number
  rest: Float32Array // x,y in model px
  uv: Float32Array
  index: Uint16Array | Uint32Array
  out: Float32Array
}

export function buildMesh(layer: MbLayer): Mesh {
  const { w, h, x, y } = layer.rect
  // strand-level hair physics needs a finer grid so neighbouring strands can move apart
  const cell = layer.clump ? 14 : layer.physics && layer.physics.chains.some((c) => c.width) ? 16 : 22
  const cols = clamp(Math.round(w / cell), 3, 80)
  const rows = clamp(Math.round(h / cell), 3, 80)
  const n = (cols + 1) * (rows + 1)
  const rest = new Float32Array(n * 2)
  const uv = new Float32Array(n * 2)
  let i = 0
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c <= cols; c++) {
      const u = c / cols
      const v = r / rows
      rest[i * 2] = x + u * w
      rest[i * 2 + 1] = y + v * h
      uv[i * 2] = u
      uv[i * 2 + 1] = v
      i++
    }
  }
  const idx = n > 65535 ? new Uint32Array(cols * rows * 6) : new Uint16Array(cols * rows * 6)
  let k = 0
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * (cols + 1) + c
      const b = a + 1
      const d = a + cols + 1
      const e = d + 1
      idx[k++] = a
      idx[k++] = b
      idx[k++] = d
      idx[k++] = b
      idx[k++] = e
      idx[k++] = d
    }
  }
  return { cols, rows, rest, uv, index: idx, out: new Float32Array(n * 2) }
}

/** Opacity of a layer for the current pose (eye/mouth swaps, expressions). */
export function layerAlpha(layer: MbLayer, pose: Pose, model: MbModel): number {
  if (!layer.visible) return 0
  let a = layer.opacity
  const exprTotal = Object.values(pose.expressions).reduce((s, v) => Math.max(s, v), 0)
  switch (layer.role) {
    case 'eye':
    case 'eyeMask':
    case 'iris': {
      const o = layer.side === 'L' ? pose.eyeL : pose.eyeR
      const hasClosed = model.layers.some((l) => l.role === 'eyeClosed' && l.side === layer.side)
      a *= hasClosed ? smooth(0.2, 0.32, o) : 1
      break
    }
    case 'eyeClosed': {
      const o = layer.side === 'L' ? pose.eyeL : pose.eyeR
      a *= 1 - smooth(0.24, 0.36, o)
      break
    }
    case 'mouthHalf': {
      const o = pose.mouth
      // mouth drawings swap in a short window mid-way instead of a long cross-fade (two half-transparent mouths
      // show doubled lips); the shape keeps changing continuously through the deformer
      a *= smooth(0.13, 0.19, o) * (1 - smooth(0.6, 0.66, o))
      break
    }
    case 'mouthOpen': {
      const hasHalf = model.layers.some((l) => l.role === 'mouthHalf')
      a *= hasHalf ? smooth(0.6, 0.66, pose.mouth) : smooth(0.25, 0.33, pose.mouth)
      break
    }
    case 'expression': {
      const e = pose.expressions[layer.expression ?? ''] ?? 0
      if (layer.exprPart === 'eye') {
        const o = layer.side === 'L' ? pose.eyeL : pose.eyeR
        const hasClosed = model.layers.some((l) => l.role === 'eyeClosed' && l.side === layer.side)
        a *= e * (hasClosed ? smooth(0.2, 0.32, o) : 1)
      } else if (layer.exprPart === 'mouth') a *= e * (1 - smooth(0.13, 0.19, pose.mouth))
      else a *= e
      return a
    }
  }
  // the regular eye / closed mouth step aside while an expression's own eye or mouth is showing
  if (layer.role === 'eye' || layer.role === 'iris' || layer.role === 'eyeMask' || layer.role === 'mouth') {
    let cover = 0
    for (const l of model.layers) {
      if (l.role !== 'expression' || !l.visible) continue
      const hit = layer.role === 'mouth' ? l.exprPart === 'mouth' : l.exprPart === 'eye' && l.side === layer.side
      if (hit) cover = Math.max(cover, pose.expressions[l.expression ?? ''] ?? 0)
    }
    a *= 1 - cover
  }
  // Expressions sit on top of eyes/mouth; nothing to do for base layers.
  void exprTotal
  return a
}

function rot(p: Vec2, c: Vec2, ang: number): Vec2 {
  if (ang === 0) return p
  const s = Math.sin(ang)
  const co = Math.cos(ang)
  const dx = p.x - c.x
  const dy = p.y - c.y
  return { x: c.x + dx * co - dy * s, y: c.y + dx * s + dy * co }
}

/**
 * Global transform for a point belonging to a group. `depth` drives the head parallax.
 * Exposed so physics roots follow the exact same motion as the meshes.
 */
export function transformPoint(
  model: MbModel,
  group: MbLayer['group'],
  depth: number,
  px: number,
  py: number,
  pose: Pose,
  sphere = true,
  /** move the point exactly like this anchor (a rigid piece: translation + head roll, no warp) */
  anchor?: Vec2
): Vec2 {
  const rig = model.rig
  const C = rig.faceCenter
  const R = rig.faceRadius
  let x = px
  let y = py

  if (group === 'head') {
    const par = rig.head.parallax
    const ax = anchor ? anchor.x : x
    const ay = anchor ? anchor.y : y
    const u = clamp((ax - C.x) / R.x, -1.6, 1.6)
    const v = clamp((ay - C.y) / R.y, -1.6, 1.6)
    const z = sphere ? Math.sqrt(Math.max(0, 1 - (u * u + v * v) * 0.45)) : 0
    const K = 0.13 * par
    const dz = depth + 0.38 * z
    x += pose.yaw * K * R.x * dz
    y += pose.pitch * K * 0.8 * R.y * dz
    // compress the side turning away, stretch the other
    x -= pose.yaw * 0.07 * par * R.x * u * Math.abs(u) * 0.6
    y -= pose.pitch * 0.05 * par * R.y * v * Math.abs(v) * 0.6
    const p = rot({ x, y }, rig.neck, pose.roll)
    x = p.x
    y = p.y
  }

  // breathing: shoulders/chest rise, head rides along
  const breathAmp = model.height * 0.0045 * pose.breath
  if (rig.rigid) {
    // rigid parts: the upper body (and the head on it) turns about the hip and shifts as one piece; the lower body
    // stands on the floor. Breathing and landing lift or lower whole parts, nothing is stretched.
    if (group === 'legs') {
      if (!rig.plant) {
        const p = rot({ x, y }, rig.hip, pose.bodyRoll)
        x = p.x + pose.bodyX
        y = p.y
      }
      return { x, y: y - pose.lift }
    }
    // (a body in one piece reaching the frame's bottom edge does not lift off it: then only the head breathes)
    const dip = rig.plant ? clamp(pose.squash, -0.2, 0.25) * rig.faceRadius.y * 0.35 : 0
    y += dip - breathAmp * (group === 'head' ? 1 : rig.plant ? 0.8 : 0)
    const p = rot({ x, y }, rig.hip, pose.bodyRoll)
    return { x: p.x + pose.bodyX, y: p.y - pose.lift }
  }
  if (group === 'head') {
    y -= breathAmp
  } else if (group === 'body') {
    const w = smooth(rig.hip.y, rig.neck.y, y)
    y -= breathAmp * w
    x = rig.neck.x + (x - rig.neck.x) * (1 + 0.004 * pose.breath * w)
  }

  // body sway around the hip; on a full-body model the legs stand on the floor, eased in from the hip to the knees
  const plantW = rig.plant && group !== 'head' ? smooth(rig.hip.y + (model.height - rig.hip.y) * 0.45, rig.hip.y, py) : 1
  if (pose.bodyRoll !== 0 && plantW > 0) {
    const p = rot({ x, y }, rig.hip, pose.bodyRoll * plantW)
    x = p.x
    y = p.y
  }
  x += pose.bodyX * plantW

  // squash & stretch around the bottom center, then lift
  const by = model.height
  const bx = rig.hip.x
  x = bx + (x - bx) * (1 + pose.squash * 0.55)
  y = by + (y - by) * (1 - pose.squash)
  y -= pose.lift
  return { x, y }
}

/**
 * Back hair wraps around the head on a turn: the side turning away tucks in behind the head and the near side
 * opens up a little, instead of both sides staying as wide as in the front view.
 */
/**
 * Back hair is flat paint, not a shell around a head: a strong opposite parallax only pulls it out from under the
 * front hair (its edge then shows beside the bangs). Half of the stored depth keeps the turn readable.
 */
function backDepth(d: number) {
  return d * 0.5
}

function wrapBackHair(model: MbModel, p: Vec2, rx: number, ry: number, pose: Pose) {
  const rig = model.rig
  const C = rig.faceCenter
  const R = rig.faceRadius
  if (!pose.yaw) return
  const u = clamp((rx - C.x) / R.x, -1.6, 1.6)
  const s = Math.sign(pose.yaw)
  const away = u * s > 0
  // strongest around the head, fading out over one face height below the chin
  const chin = rig.eyeLine + R.y / 1.1
  const fall = 1 - smooth(chin, chin + R.y * 1.6, ry)
  const k = Math.abs(pose.yaw) * rig.head.parallax * R.x * Math.min(1.3, Math.abs(u)) * fall
  p.x += away ? -s * k * 0.17 : -s * k * 0.05
}

/**
 * A hair lock: bends along its root→tip axis without changing length (orientation at each arc length, summed up
 * from the root, like a cantilever), keeps its shape across the axis, and moves rigidly with the head. The first part
 * of the lock rests on the skull and does not bend. After the "hair clumps" of Keshin2D Unlimited (MIT).
 */
const LOCK_N = 24

/** Point mapper of a hair lock for the current pose (rest model px -> screen model px). */
function lockMapper(model: MbModel, layer: MbLayer, pose: Pose) {
  const c = layer.clump!
  const rig = model.rig
  const rx = c.root.x
  const ry = c.root.y
  const dx0 = c.tip.x - rx
  const dy0 = c.tip.y - ry
  const len = Math.max(30, Math.hypot(dx0, dy0))
  const ux = dx0 / len
  const uy = dy0 / len
  const wx = -uy
  const wy = ux
  const [phi, phi2] = pose.clumps?.[layer.id] ?? [0, 0]
  const t0 = c.kind === 'back' ? 0.1 : 0.22
  // swing limits: bangs stay compact; locks beside the face barely swing into it
  const AMAX = c.kind === 'bangs' ? 0.22 : 0.4
  const inward = c.kind === 'side' ? (rx < rig.faceCenter.x ? -1 : 1) : 0
  const step = (len * 1.35) / LOCK_N
  const tab = new Float32Array((LOCK_N + 1) * 3)
  let X = 0
  let Y = 0
  let a0 = 0
  for (let i = 1; i <= LOCK_N; i++) {
    const tt = clamp(((i * step) / len - t0) / (1 - t0), 0, 1.3)
    let a = phi * Math.pow(tt, 1.55) + (phi2 - phi) * 0.72 * Math.pow(tt, 2.3)
    a = AMAX * Math.tanh(a / AMAX)
    if (inward && a * inward > 0) a = inward * 0.07 * Math.tanh((a * inward) / 0.07)
    const am = (a + a0) / 2
    X += (ux * Math.cos(am) - uy * Math.sin(am)) * step
    Y += (ux * Math.sin(am) + uy * Math.cos(am)) * step
    a0 = a
    tab[i * 3] = X
    tab[i * 3 + 1] = Y
    tab[i * 3 + 2] = a
  }
  // rigid head motion of the whole lock, taken at its root (back locks also tuck behind the head on a turn)
  const anchor = c.root
  const A = transformPoint(model, 'head', layer.depth, rx, ry, pose, false, anchor)
  const wrapX = A.x
  if (c.kind === 'back') wrapBackHair(model, A, rx, ry, pose)
  const wrapDx = A.x - wrapX
  const lowerH = rig.faceRadius.y / 1.1
  const chin = rig.eyeLine + lowerH
  return (x: number, y: number): Vec2 => {
    const a = (x - rx) * ux + (y - ry) * uy
    const nn = (x - rx) * wx + (y - ry) * wy
    let px = x
    let py = y
    if (a > 0) {
      const fi = Math.min(a / step, LOCK_N - 1e-3)
      const k = Math.floor(fi)
      const fr = fi - k
      const j = k * 3
      const bx = tab[j] + (tab[j + 3] - tab[j]) * fr
      const by = tab[j + 1] + (tab[j + 4] - tab[j + 1]) * fr
      const th = tab[j + 2] + (tab[j + 5] - tab[j + 2]) * fr
      const cs = Math.cos(th)
      const sn = Math.sin(th)
      px = rx + bx + nn * (wx * cs - wy * sn)
      py = ry + by + nn * (wx * sn + wy * cs)
    }
    const p = transformPoint(model, 'head', layer.depth, px, py, pose, false, anchor)
    p.x += wrapDx
    // long hair lying on the shoulders follows the body there, eased in over a long stretch
    const t = 0.7 * smooth(chin, chin + lowerH * 2.6, py)
    if (t > 0) {
      const q = transformPoint(model, 'body', 0, px, py, pose)
      p.x += (q.x - p.x) * t
      p.y += (q.y - p.y) * t
    }
    return p
  }
}

/**
 * A hair lock: bends along its root→tip axis without changing length (orientation at each arc length, summed up
 * from the root, like a cantilever), keeps its shape across the axis, and moves rigidly with the head. The first part
 * of the lock rests on the skull and does not bend. After the "hair clumps" of Keshin2D Unlimited (MIT).
 */
function deformLock(model: MbModel, layer: MbLayer, mesh: Mesh, pose: Pose) {
  const map = lockMapper(model, layer, pose)
  const { rest, out } = mesh
  for (let i = 0; i < rest.length / 2; i++) {
    const p = map(rest[i * 2], rest[i * 2 + 1])
    out[i * 2] = p.x
    out[i * 2 + 1] = p.y
  }
}

/**
 * A rigid piece fastened to another layer: the attach point follows that layer, the piece turns with it (measured
 * from a second point a little below), and keeps its shape exactly.
 */
function deformPinned(model: MbModel, layer: MbLayer, mesh: Mesh, pose: Pose) {
  const pin = layer.pin!
  const host = model.layers.find((l) => l.id === pin.to)
  const d = Math.max(8, model.rig.faceRadius.y * 0.25)
  let map: (x: number, y: number) => Vec2
  if (host?.clump) map = lockMapper(model, host, pose)
  else {
    const g = host?.group ?? 'head'
    const dep = host?.depth ?? 0.3
    map = (x, y) => transformPoint(model, g, dep, x, y, pose, false, pin.at)
  }
  const P = map(pin.at.x, pin.at.y)
  const Q = map(pin.at.x, pin.at.y + d)
  const ang = Math.atan2(Q.x - P.x, Q.y - P.y) * -1
  const cs = Math.cos(ang)
  const sn = Math.sin(ang)
  const { rest, out } = mesh
  for (let i = 0; i < rest.length / 2; i++) {
    const dx = rest[i * 2] - pin.at.x
    const dy = rest[i * 2 + 1] - pin.at.y
    out[i * 2] = P.x + dx * cs - dy * sn
    out[i * 2 + 1] = P.y + dx * sn + dy * cs
  }
}

export function deformLayer(model: MbModel, layer: MbLayer, mesh: Mesh, pose: Pose) {
  const { rest, out } = mesh
  const r = layer.rect
  const n = rest.length / 2

  // local swaps
  let localPivotY = 0
  let localScaleY = 1
  let localPivotX = 0
  let localScaleX = 1
  let shiftX = 0
  let shiftY = 0
  const exprEye = layer.role === 'expression' && layer.exprPart === 'eye'
  if (layer.role === 'eye' || layer.role === 'eyeClosed' || layer.role === 'eyeMask' || layer.role === 'iris' || exprEye) {
    const o = layer.side === 'L' ? pose.eyeL : pose.eyeR
    // iris, eye-white mask and an expression's eye squash about the open eye's own pivot, so they stay registered
    const er = layer.role === 'eyeMask' || layer.role === 'iris' || exprEye ? (model.layers.find((l) => l.role === 'eye' && l.side === layer.side)?.rect ?? r) : r
    localPivotY = er.y + er.h * 0.62
    if (layer.role === 'iris') {
      // free room inside the eye white is about a quarter of the eye width per side; vertical travel is small
      // small travel reads natural; big swings leave a lot of bare white and look startled
      shiftX = (pose.gazeX ?? 0) * er.w * 0.085
      shiftY = (pose.gazeY ?? 0) * er.h * 0.045
    }
    // the open eye squashes toward the lower lid; it is swapped for the closed eye only in a short window
    if (layer.role !== 'eyeClosed') localScaleY = lerp(0.18, 1, smooth(0.12, 1, o))
    // the closed lash line rides a little high while the lid is still coming down
    else localScaleY = lerp(1, 1.25, smooth(0, 0.3, o))
  } else if (layer.role === 'mouthOpen') {
    localPivotY = r.y + r.h * 0.3
    localScaleY = lerp(0.55, 1, smooth(0.0, 0.85, pose.mouth))
  } else if (layer.role === 'mouthHalf') {
    localPivotY = r.y + r.h * 0.3
    localScaleY = lerp(0.7, 1, smooth(0.0, 0.4, pose.mouth))
  }
  const isMouth = layer.role === 'mouth' || layer.role === 'mouthOpen' || layer.role === 'mouthHalf'
  if (isMouth) {
    // vowels: い・え pull the corners out, う・お round it; looking down makes the mouth read smaller
    const wide = pose.mouthWide ?? 0
    const down = Math.max(0, pose.pitch)
    localPivotX = r.x + r.w / 2
    localScaleX = (1 + wide * (wide > 0 ? 0.16 : 0.22)) * (1 - 0.1 * down)
    if (!localPivotY) localPivotY = r.y + r.h * 0.4
    localScaleY *= (1 - 0.08 * down) * (1 - Math.max(0, wide) * 0.12)
  }

  if (layer.clump) {
    deformLock(model, layer, mesh, pose)
    return
  }
  if (layer.pin) {
    deformPinned(model, layer, mesh, pose)
    return
  }
  // an arm turns about its shoulder first (eased in over the top of the arm, which stays under the sleeve seam)
  const arm = layer.arm
  let armA = 0
  let armL = 1
  if (arm && arm.swing !== false) {
    armA = pose.arms?.[layer.side === 'R' ? 1 : 0] ?? 0
    armL = Math.max(20, Math.hypot(arm.hand.x - arm.shoulder.x, arm.hand.y - arm.shoulder.y))
  }
  // a wing or a tail: one rigid turn about its root, then the body's motion
  if (layer.swing) {
    const a = pose.swings?.[layer.id] ?? 0
    for (let i = 0; i < n; i++) {
      const q = a ? rot({ x: rest[i * 2], y: rest[i * 2 + 1] }, layer.swing.root, a) : { x: rest[i * 2], y: rest[i * 2 + 1] }
      const p = transformPoint(model, layer.group, layer.depth, q.x, q.y, pose)
      out[i * 2] = p.x
      out[i * 2 + 1] = p.y
    }
    return
  }
  // rigid arm pieces: the forearm turns about the elbow, then the whole arm about the shoulder; no bending
  if (arm && model.rig.rigid) {
    const side = layer.side === 'R' ? 1 : 0
    const a1 = arm.swing === false ? 0 : (pose.arms?.[side] ?? 0)
    const a2 = arm.swing === false || arm.seg !== 'fore' || !arm.elbow ? 0 : (pose.arms2?.[side] ?? 0)
    for (let i = 0; i < n; i++) {
      let q = { x: rest[i * 2], y: rest[i * 2 + 1] }
      if (a2) q = rot(q, arm.elbow!, a2)
      if (a1) q = rot(q, arm.shoulder, a1)
      const p = transformPoint(model, layer.group, layer.depth, q.x, q.y, pose)
      out[i * 2] = p.x
      out[i * 2 + 1] = p.y
    }
    return
  }
  const hair = layer.physics ? pose.hair[layer.id] : undefined
  const chains = layer.physics?.chains

  for (let i = 0; i < n; i++) {
    const rx = rest[i * 2] + shiftX
    let ry = rest[i * 2 + 1] + shiftY
    if (localScaleY !== 1) ry = localPivotY + (ry - localPivotY) * localScaleY
    let lx = localScaleX !== 1 ? localPivotX + (rx - localPivotX) * localScaleX : rx
    if (armA) {
      const t = Math.hypot(lx - arm!.shoulder.x, ry - arm!.shoulder.y) / armL
      const q = rot({ x: lx, y: ry }, arm!.shoulder, armA * smooth(0.04, 0.3, t))
      lx = q.x
      ry = q.y
    }
    const depth = layer.role === 'hairBack' || layer.role === 'hairAcc' ? backDepth(layer.depth) : layer.depth
    const p = transformPoint(model, layer.group, depth, lx, ry, pose)
    if (layer.role === 'hairBack' || layer.role === 'hairAcc') wrapBackHair(model, p, rx, ry, pose)
    if ((layer.role === 'hairFront' || layer.role === 'hairBack' || layer.role === 'hairAcc') && layer.group === 'head') {
      const rig = model.rig
      const lowerH = rig.faceRadius.y / 1.1
      const chin = rig.eyeLine + lowerH
      // side locks hang beside the face in the same space as the back hair: from the cheek down they take the back
      // hair's motion, so the two never slide apart (bangs over the face keep the face's motion)
      if (layer.role === 'hairFront') {
        const u = Math.abs((rx - rig.faceCenter.x) / rig.faceRadius.x)
        const t = smooth(rig.eyeLine - lowerH * 0.1, rig.eyeLine + lowerH * 0.9, ry) * smooth(0.55, 0.95, u)
        if (t > 0) {
          const back = model.layers.find((l) => l.role === 'hairBack')
          const q = transformPoint(model, 'head', backDepth(back?.depth ?? -0.3), lx, ry, pose)
          wrapBackHair(model, q, rx, ry, pose)
          p.x += (q.x - p.x) * t
          p.y += (q.y - p.y) * t
        }
      }
      // below the chin long hair lies on the shoulders and back: it eases over to the body's motion along a long
      // stretch (a short one bends every lock at the same height), and the side locks and back hair do it together
      const t = 0.85 * smooth(chin, chin + lowerH * 2.6, ry)
      if (t > 0) {
        const q = transformPoint(model, 'body', 0, lx, ry, pose)
        p.x += (q.x - p.x) * t
        p.y += (q.y - p.y) * t
      }
    }
    if (hair && chains) {
      let wsum = 0
      let dx = 0
      let dy = 0
      for (let c = 0; c < chains.length; c++) {
        const ch = chains[c]
        const d = clamp((rest[i * 2 + 1] - ch.root.y) / ch.length, 0, 1)
        if (d <= 0) continue
        const nodes = hair[c]
        if (!nodes) continue
        // piecewise-linear interpolation along the strand (node 0 at 1/3, 1 at 2/3, 2 at tip)
        const f = d * 3
        let ox: number
        let oy: number
        if (f <= 1) {
          ox = nodes[0].x * f
          oy = nodes[0].y * f
        } else if (f <= 2) {
          ox = lerp(nodes[0].x, nodes[1].x, f - 1)
          oy = lerp(nodes[0].y, nodes[1].y, f - 1)
        } else {
          ox = lerp(nodes[1].x, nodes[2].x, f - 2)
          oy = lerp(nodes[1].y, nodes[2].y, f - 2)
        }
        const spread = ch.width ?? Math.max(40, Math.abs(ch.length) * 0.6)
        const wx = chains.length > 1 ? Math.exp(-(((rx - ch.anchorX) / spread) ** 2)) : 1
        const ease = Math.pow(d, 1.25)
        dx += ox * ease * wx
        dy += oy * ease * wx
        wsum += wx
      }
      if (wsum > 0 && chains.length > 1) {
        dx /= wsum
        dy /= wsum
      }
      p.x += dx
      p.y += dy
    }
    out[i * 2] = p.x
    out[i * 2 + 1] = p.y
  }
}
