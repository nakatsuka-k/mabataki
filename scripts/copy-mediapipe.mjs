// Copies MediaPipe WASM runtime + face model into the renderer public dir so the app works offline.
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
const src = join(root, 'node_modules/@mediapipe/tasks-vision/wasm')
const dest = join(root, 'src/renderer/public/mediapipe')
if (!existsSync(src)) process.exit(0)
mkdirSync(dest, { recursive: true })
cpSync(src, dest, { recursive: true })

const model = join(dest, 'face_landmarker.task')
if (!existsSync(model)) {
  const url = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task'
  const res = await fetch(url)
  if (res.ok) writeFileSync(model, Buffer.from(await res.arrayBuffer()))
  else console.warn('face_landmarker.task download failed:', res.status)
}
