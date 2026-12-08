import type { Pose } from './animator'

export function decodePose(msg: { p: number[]; e: Record<string, number>; h: Record<string, number[][]>; c?: Record<string, [number, number]>; a?: [number, number]; a2?: [number, number]; s?: Record<string, number> }): Pose {
  const [yaw, pitch, roll, eyeL, eyeR, mouth, bodyRoll, bodyX, breath, lift, squash, mouthWide = 0, gazeX = 0, gazeY = 0] = msg.p
  const hair: Pose['hair'] = {}
  for (const [k, chains] of Object.entries(msg.h)) hair[k] = chains.map((c) => [0, 1, 2].map((i) => ({ x: c[i * 2], y: c[i * 2 + 1] })))
  return { yaw, pitch, roll, eyeL, eyeR, mouth, mouthWide, gazeX, gazeY, bodyRoll, bodyX, breath, lift, squash, expressions: msg.e, hair, clumps: msg.c ?? {}, arms: msg.a, arms2: msg.a2, swings: msg.s }
}
