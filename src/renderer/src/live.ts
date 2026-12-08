export type Frame = 'full' | 'bust' | 'face'

// Live input controller: camera + mic -> player input, and pose broadcast to OBS/overlay.
import type { Pose } from './engine/animator'
import { FaceTracker, type FaceFrame } from './tracking/face'
import { VoiceMeter } from './tracking/audio'
import { player, useApp } from './store'
import { AutoActor } from './engine/autoact'

export const live = {
  face: null as FaceTracker | null,
  voice: new VoiceMeter(),
  lastFace: null as FaceFrame | null,
  micMouth: true,
  manual: { yaw: 0, pitch: 0, gazeX: 0, gazeY: 0 },
  level: 0,
  broadcasting: true,
  /** what the stream shows: the whole figure, from the waist up, or the face */
  frame: 'full' as Frame,
  lastSend: 0,
  /** without a camera: look at the desktop cursor / act on its own / stay still */
  idleMode: 'mouse' as 'mouse' | 'auto' | 'off',
  cursor: null as { x: number; y: number; w: number; h: number } | null,
  cursorT: 0,
  cursorMoved: 0,
  actor: new AutoActor(() => player.current?.model?.expressions.map((e) => e.name) ?? [])
}

;(window as unknown as { __mabataki: object }).__mabataki = { ...(window as unknown as { __mabataki: object }).__mabataki, live }

export async function setCamera(on: boolean) {
  const s = useApp.getState()
  if (on) {
    if (!live.face) live.face = new FaceTracker((f) => (live.lastFace = f))
    live.face.mirror = s.settings?.mirror ?? true
    try {
      await live.face.start(s.settings?.cameraId || undefined)
      s.set({ camOn: true })
    } catch (e) {
      s.notify('カメラを開けませんでした：' + (e as Error).message, true)
      s.set({ camOn: false })
    }
  } else {
    live.face?.stop()
    live.lastFace = null
    s.set({ camOn: false })
  }
}

export async function setMic(on: boolean) {
  const s = useApp.getState()
  if (on) {
    try {
      await live.voice.start(s.settings?.micId || undefined)
      s.set({ micOn: true })
    } catch (e) {
      s.notify('マイクを開けませんでした：' + (e as Error).message, true)
      s.set({ micOn: false })
    }
  } else {
    live.voice.stop()
    s.set({ micOn: false })
  }
}

/** Called every frame before the animator steps. */
export function feedInput(dt: number) {
  const p = player.current
  if (!p || !p.animator) return
  const inp = p.input
  const f = live.lastFace
  const v = live.voice.sample(dt)
  live.level = v.level
  if (f && f.found) {
    inp.yaw = f.yaw
    inp.pitch = f.pitch
    inp.roll = f.roll
    inp.eyeL = f.eyeL
    inp.eyeR = f.eyeR
    inp.bodyX = f.bodyX * 0.6
    inp.gazeX = f.gazeX
    inp.gazeY = f.gazeY
    inp.gazeTracked = true
    inp.mouth = Math.max(f.mouth, live.micMouth ? v.mouth : 0)
    // camera: smile widens, otherwise the voice decides the shape
    inp.mouthWide = live.micMouth && v.mouth > f.mouth ? v.wide : Math.min(1, f.smile * 1.2)
    p.animator.trackedEyes = true
    p.animator.trackedHead = true
  } else {
    inp.yaw = live.manual.yaw
    inp.pitch = live.manual.pitch
    inp.roll = 0
    inp.bodyX = 0
    // (manual gaze is for scripted checks; 0 = idle eye darts)
    inp.gazeX = live.manual.gazeX
    inp.gazeY = live.manual.gazeY
    inp.gazeTracked = !!(live.manual.gazeX || live.manual.gazeY)
    inp.eyeL = 1
    inp.eyeR = 1
    inp.mouth = live.micMouth ? v.mouth : 0
    inp.mouthWide = live.micMouth ? v.wide : 0
    p.animator.trackedEyes = false
    p.animator.trackedHead = false
    inp.lookX = undefined
    inp.lookY = undefined
  }
  inp.voice = v.level
  // no camera, nobody steering by hand: follow the desktop cursor, or act on its own
  const steering = !!(live.manual.yaw || live.manual.pitch || live.manual.gazeX || live.manual.gazeY)
  if (!(f && f.found) && !steering) {
    if (live.idleMode === 'mouse') {
      const now = performance.now()
      if (now - live.cursorT > 33) {
        live.cursorT = now
        window.mb.cursor?.().then((c) => {
          if (c && live.cursor && (Math.abs(c.x - live.cursor.x) > 2 || Math.abs(c.y - live.cursor.y) > 2)) live.cursorMoved = performance.now()
          live.cursor = c
        })
      }
      const c = live.cursor
      if (c) {
        inp.lookX = Math.max(-1, Math.min(1, c.x / (c.w * 0.45)))
        inp.lookY = Math.max(-1, Math.min(1, c.y / (c.h * 0.6)))
        inp.gazeTracked = true
      }
    } else if (live.idleMode === 'auto') {
      const mouth = inp.mouth
      live.actor.step(dt, inp, p.animator)
      // the real voice still drives the mouth when the mic is on
      if (mouth > inp.mouth) inp.mouth = mouth
    }
  }
}

/** Pose -> compact JSON for the OBS stage / overlay window. */
export function broadcast(pose: Pose) {
  if (!live.broadcasting) return
  const now = performance.now()
  if (now - live.lastSend < 15) return
  live.lastSend = now
  const r = (x: number) => Math.round(x * 1000) / 1000
  const hair: Record<string, number[][]> = {}
  for (const [k, chains] of Object.entries(pose.hair)) hair[k] = chains.map((c) => c.flatMap((n) => [r(n.x), r(n.y)]))
  window.mb.live.pose(
    JSON.stringify({
      type: 'pose',
      p: [r(pose.yaw), r(pose.pitch), r(pose.roll), r(pose.eyeL), r(pose.eyeR), r(pose.mouth), r(pose.bodyRoll), r(pose.bodyX), r(pose.breath), r(pose.lift), r(pose.squash), r(pose.mouthWide), r(pose.gazeX), r(pose.gazeY)],
      e: pose.expressions,
      h: hair,
      c: Object.fromEntries(Object.entries(pose.clumps ?? {}).map(([k, v]) => [k, [r(v[0]), r(v[1])]])),
      a: pose.arms ? [r(pose.arms[0]), r(pose.arms[1])] : undefined,
      a2: pose.arms2 ? [r(pose.arms2[0]), r(pose.arms2[1])] : undefined,
      s: pose.swings ? Object.fromEntries(Object.entries(pose.swings).map(([k, v]) => [k, r(v)])) : undefined,
      f: live.frame
    })
  )
}

export { decodePose } from './engine/posecodec'
