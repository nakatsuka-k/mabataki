// Local output server for OBS / streaming software.
//   http://127.0.0.1:<port>/            -> stage page (transparent background, use as Browser Source)
//   http://127.0.0.1:<port>/model.json  -> the model currently on air
//   ws://127.0.0.1:<port>/ws            -> pose stream pushed by the studio window
import { createServer, type Server } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import { modelDir } from './models'

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2'
}

export class OutputServer {
  private server: Server | null = null
  private wss: WebSocketServer | null = null
  private clients = new Set<WebSocket>()
  onAirModel: string | null = null
  port = 0
  lastPose = ''

  constructor(private rendererDir: string, private devUrl?: string) {}

  start(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => this.handle(req.url ?? '/', res))
      server.on('error', reject)
      server.listen(port, '127.0.0.1', () => {
        this.server = server
        this.port = port
        this.wss = new WebSocketServer({ server, path: '/ws' })
        this.wss.on('connection', (ws) => {
          this.clients.add(ws)
          ws.on('close', () => this.clients.delete(ws))
          if (this.onAirModel) ws.send(JSON.stringify({ type: 'model', id: this.onAirModel }))
        })
        resolve(port)
      })
    })
  }

  async restart(port: number) {
    await this.stop()
    return this.start(port)
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      for (const c of this.clients) c.terminate()
      this.clients.clear()
      this.wss?.close()
      if (this.server) this.server.close(() => resolve())
      else resolve()
      this.server = null
    })
  }

  get clientCount() {
    return this.clients.size
  }

  setModel(id: string | null) {
    this.onAirModel = id
    this.broadcast(JSON.stringify({ type: 'model', id }))
  }

  broadcast(msg: string) {
    for (const c of this.clients) if (c.readyState === 1) c.send(msg)
  }

  private handle(url: string, res: import('node:http').ServerResponse) {
    const path = decodeURIComponent(url.split('?')[0])
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader('cache-control', 'no-store')
    if (path === '/' || path === '/stage') {
      if (this.devUrl) {
        res.writeHead(302, { location: `${this.devUrl}/stage.html${url.includes('?') ? url.slice(url.indexOf('?')) : ''}` })
        return res.end()
      }
      return this.file(join(this.rendererDir, 'stage.html'), res)
    }
    if (path === '/model.json') {
      if (!this.onAirModel) {
        res.writeHead(404)
        return res.end('no model')
      }
      return this.file(join(modelDir(this.onAirModel), 'model.json'), res)
    }
    if (path.startsWith('/models/')) {
      const rel = normalize(path.slice('/models/'.length)).replace(/^(\.\.[/\\])+/, '')
      const [id, ...rest] = rel.split(/[/\\]/)
      return this.file(join(modelDir(id), ...rest), res)
    }
    const rel = normalize(path).replace(/^(\.\.[/\\])+/, '')
    return this.file(join(this.rendererDir, rel), res)
  }

  private file(p: string, res: import('node:http').ServerResponse) {
    if (!existsSync(p)) {
      res.writeHead(404)
      return res.end('not found')
    }
    res.writeHead(200, { 'content-type': MIME[extname(p)] ?? 'application/octet-stream' })
    res.end(readFileSync(p))
  }
}
