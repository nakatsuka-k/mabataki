// Mabataki model format. A model is a stack of textured meshes plus a small rig description.
// Everything is expressed in model pixels (the coordinate space of the source illustration).

export type Vec2 = { x: number; y: number }
export type Rect = { x: number; y: number; w: number; h: number }

export type LayerRole =
  | 'body' // torso, clothes, neck (and the arms when they are not their own layers)
  | 'legs' // full-body models: everything below the waist; stands on the floor
  | 'arm' // one arm (side L/R) or both arms in front of the body; swings from the shoulder
  | 'wing' // a wing (side L/R): flaps about where it grows from the back
  | 'tail' // a tail: sways about its root
  | 'hairBack' // all hair except bangs; sits in front of body, behind face
  | 'hairAcc' // ribbons / clips fastened to the back hair; drawn over it and swings with it
  | 'face' // face skin, ears, brows, nose, head accessories
  | 'eye' // open eye (one per side)
  | 'eyeClosed' // closed eye texture for the same side
  | 'eyeMask' // eye white of the same side: never drawn, only clips the iris (stencil)
  | 'iris' // iris + pupil of the same side, moves with the gaze inside the eye white
  | 'mouth' // closed mouth
  | 'mouthHalf'
  | 'mouthOpen'
  | 'expression' // full-region overlay for a named expression
  | 'hairFront' // bangs
  | 'extra' // user layers

/** 'legs' = the lower body of a model built from rigid parts: it stands on the floor (moves only on a jump). */
export type LayerGroup = 'root' | 'body' | 'head' | 'legs'

export interface PhysicsChain {
  /** Anchor point where the strand is attached (model px). */
  root: Vec2
  /** Strand length in model px (vertical extent affected). */
  length: number
  /** Horizontal center of influence for multi-chain layers (model px). */
  anchorX: number
  /** Horizontal reach of the chain (model px, Gaussian sigma). Strand chains are narrow; default ~0.6 x length. */
  width?: number
  /** Spring stiffness multiplier, so neighbouring strands do not swing in lockstep. */
  k?: number
}

export interface MbLayer {
  id: string
  name: string
  role: LayerRole
  side?: 'L' | 'R'
  /** Expression name for role === 'expression'. */
  expression?: string
  /**
   * Which piece of an expression this layer is. 'eye' replaces that side's eye (still blinks), 'mouth' replaces the
   * closed mouth (talking shows the regular mouth shapes), 'face' is the rest (brows, blush). Unset = whole overlay.
   */
  exprPart?: 'eye' | 'mouth' | 'face'
  group: LayerGroup
  rect: Rect
  /** Key into the model's image table. */
  image: string
  /** Parallax depth used for head turns. Positive moves with the face, negative moves against it. */
  depth: number
  visible: boolean
  opacity: number
  /**
   * One hair lock drawn as its own layer (the Live2D way: a lock per part, swung as a pendulum). The lock keeps its
   * shape: it moves rigidly with the head and bends along its axis without stretching. Takes over from `physics`.
   */
  clump?: {
    root: Vec2
    tip: Vec2
    kind: 'bangs' | 'side' | 'back' | 'base'
    /** stiffness multiplier so neighbouring locks drift out of phase */
    k?: number
  }
  /**
   * A rigid piece fastened to another layer (a ribbon on a lock, a hat on the head): it follows the motion and the
   * rotation of that layer at the attach point and never bends.
   */
  pin?: { to: string; at: Vec2 }
  /** An arm hanging from the shoulder: swings there like a pendulum when the body moves. `swing: false` = arms held
   *  together in front of the body (hands clasped), which only follow the body. */
  arm?: { shoulder: Vec2; hand: Vec2; swing?: boolean; elbow?: Vec2; seg?: 'upper' | 'fore' }
  /** A wing or a tail: turns rigidly about its root (where it grows from the body). */
  swing?: { root: Vec2; kind: 'wing' | 'tail' }
  /** Optional hair physics (older models: chains deforming one big hair layer). */
  physics?: {
    chains: PhysicsChain[]
    stiffness: number // 0..1
    damping: number // 0..1
    amount: number // 0..2
  }
}

export interface RigConfig {
  neck: Vec2
  hip: Vec2
  faceCenter: Vec2
  faceRadius: Vec2
  /** Approximate y of the eyes (for blink squash pivots and hair splitting). */
  eyeLine: number
  head: { yaw: number; pitch: number; roll: number; parallax: number }
  body: { follow: number; sway: number }
  breath: { amount: number; speed: number }
  hair: { stiffness: number; damping: number; amount: number; wind: number }
  bounce: { height: number; squash: number }
  idle: { motion: number; blinkMin: number; blinkMax: number }
  /** Hop when speaking (PNGTuber style). 0 disables. */
  voiceHop: number
  /** Full-body models: the legs stay on the floor; the body above the hip sways and breathes about it. */
  plant?: boolean
  /** Arm swing amount (0 = arms move rigidly with the body). */
  arms?: number
  /**
   * The body is cut into rigid parts (upper body, lower body, upper arms, forearms) that only turn and shift — like a
   * cut-out puppet — instead of one mesh that bends. Breathing and landing move the parts; nothing stretches.
   */
  rigid?: boolean
}

export interface MbModel {
  format: 'mabataki'
  version: 1
  name: string
  width: number
  height: number
  layers: MbLayer[]
  rig: RigConfig
  expressions: { name: string; key?: string }[]
  /** Map of image key -> data URL / blob URL / relative file path. */
  images: Record<string, string>
  /** Small thumbnail data URL. */
  thumbnail?: string
  createdAt: number
  updatedAt: number
}

/** Per-frame inputs from tracking/UI, all normalized. */
export interface InputParams {
  yaw: number // -1..1 (character turns to viewer's right when > 0)
  pitch: number // -1..1 (looks down when > 0)
  roll: number // -1..1
  eyeL: number // 0 closed .. 1 open
  eyeR: number
  mouth: number // 0..1
  /** -1 rounded (う・お) .. 1 wide (い・え) */
  mouthWide: number
  bodyX: number // -1..1 lean
  /** 0..1 voice/mic level, used for voice hop. */
  voice: number
  /** Gaze, -1..1: > 0 the irises move to the viewer's right / down. Optional (older callers). */
  gazeX?: number
  gazeY?: number
  /** True when gazeX/Y come from a tracker or a pointer (no idle eye darts on top). */
  gazeTracked?: boolean
  /**
   * Where the character looks (-1..1, > 0 = viewer's right / down), for pointer and auto-acting input. Used instead of
   * yaw/pitch/gaze when set: the eyes jump there first, the head follows a moment later and part of the way, the eyes
   * settle back as it arrives (how people turn to look; after Keshin2D Unlimited's input model).
   */
  lookX?: number
  lookY?: number
}

export const defaultInput = (): InputParams => ({
  yaw: 0,
  pitch: 0,
  roll: 0,
  eyeL: 1,
  eyeR: 1,
  mouth: 0,
  mouthWide: 0,
  bodyX: 0,
  voice: 0
})

export const defaultRig = (w: number, h: number): RigConfig => ({
  neck: { x: w / 2, y: h * 0.38 },
  hip: { x: w / 2, y: h * 0.95 },
  faceCenter: { x: w / 2, y: h * 0.25 },
  faceRadius: { x: w * 0.12, y: h * 0.11 },
  eyeLine: h * 0.24,
  head: { yaw: 1, pitch: 1, roll: 14, parallax: 1 },
  body: { follow: 0.35, sway: 1 },
  breath: { amount: 1, speed: 1 },
  hair: { stiffness: 0.5, damping: 0.5, amount: 1, wind: 0.3 },
  bounce: { height: 1, squash: 1 },
  idle: { motion: 1, blinkMin: 2.2, blinkMax: 6 },
  voiceHop: 0
})
