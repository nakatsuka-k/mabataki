import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from './store'

export const modelsRoot = () => {
  const d = join(dataDir(), 'models')
  mkdirSync(d, { recursive: true })
  return d
}

export const modelDir = (id: string) => join(modelsRoot(), id.replace(/[^a-zA-Z0-9_-]/g, ''))

export interface ModelSummary {
  id: string
  name: string
  updatedAt: number
  thumbnail?: string
  layers: number
}

export function listModels(): ModelSummary[] {
  const out: ModelSummary[] = []
  for (const id of readdirSync(modelsRoot())) {
    const p = join(modelDir(id), 'model.json')
    if (!existsSync(p)) continue
    try {
      const m = JSON.parse(readFileSync(p, 'utf8'))
      out.push({
        id,
        name: m.name,
        updatedAt: m.updatedAt ?? statSync(p).mtimeMs,
        thumbnail: existsSync(join(modelDir(id), 'thumb.png')) ? `mbfile://models/${id}/thumb.png?t=${m.updatedAt}` : undefined,
        layers: m.layers?.length ?? 0
      })
    } catch {}
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt)
}

export function readModel(id: string) {
  return JSON.parse(readFileSync(join(modelDir(id), 'model.json'), 'utf8'))
}

/** Writes model.json and any provided files (relative path -> bytes). */
export function writeModel(id: string, json: string, files: Record<string, Uint8Array>) {
  const dir = modelDir(id)
  mkdirSync(join(dir, 'images'), { recursive: true })
  for (const [rel, bytes] of Object.entries(files)) {
    const safe = rel.replace(/\.\./g, '')
    mkdirSync(join(dir, safe, '..'), { recursive: true })
    writeFileSync(join(dir, safe), bytes)
  }
  writeFileSync(join(dir, 'model.json'), json)
}

export function readModelFile(id: string, rel: string) {
  const p = join(modelDir(id), rel.replace(/\.\./g, ''))
  return existsSync(p) ? readFileSync(p) : null
}

export function deleteModel(id: string) {
  rmSync(modelDir(id), { recursive: true, force: true })
}
