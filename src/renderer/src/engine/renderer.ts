import { buildMesh, deformLayer, layerAlpha, type Mesh } from './deform'
import type { Pose } from './animator'
import type { MbModel } from './types'

const VS = `#version 300 es
in vec2 aPos;
in vec2 aUv;
uniform vec4 uView; // scale.x, scale.y, offset.x, offset.y (model px -> clip)
out vec2 vUv;
void main() {
  vUv = aUv;
  gl_Position = vec4(aPos.x * uView.x + uView.z, aPos.y * uView.y + uView.w, 0.0, 1.0);
}`

const FS = `#version 300 es
precision mediump float;
in vec2 vUv;
uniform sampler2D uTex;
uniform float uAlpha;
uniform vec3 uTint;
uniform float uTintAmt;
uniform float uCut;
uniform sampler2D uMask;
uniform float uUseMask;
out vec4 o;
void main() {
  vec4 c = texture(uTex, vUv);
  if (c.a < uCut) discard;
  // irises: multiplied by the eye-white mask drawn this frame (screen space, soft edge, follows blinks)
  if (uUseMask > 0.5) c *= texelFetch(uMask, ivec2(gl_FragCoord.xy), 0).a;
  c.rgb = mix(c.rgb, uTint * c.a, uTintAmt);
  o = c * uAlpha;
}`

interface GpuLayer {
  id: string
  mesh: Mesh
  vao: WebGLVertexArrayObject
  posBuf: WebGLBuffer
  count: number
  indexType: number
}

export interface ViewState {
  /** Model-space center shown in the middle of the viewport. */
  cx: number
  cy: number
  /** CSS px per model px. */
  zoom: number
}

export class Renderer {
  readonly gl: WebGL2RenderingContext
  private prog: WebGLProgram
  private loc: {
    pos: number
    uv: number
    view: WebGLUniformLocation
    alpha: WebGLUniformLocation
    tint: WebGLUniformLocation
    tintAmt: WebGLUniformLocation
    cut: WebGLUniformLocation
    mask: WebGLUniformLocation
    useMask: WebGLUniformLocation
  }
  // offscreen alpha target the eye-white masks are drawn into; the iris pass reads it
  private maskTex: WebGLTexture | null = null
  private maskFb: WebGLFramebuffer | null = null
  private maskSize = [0, 0]
  private textures = new Map<string, WebGLTexture>()
  private layers = new Map<string, GpuLayer>()
  private model: MbModel | null = null
  background: [number, number, number, number] = [0, 0, 0, 0]
  highlightLayer: string | null = null
  soloLayer: string | null = null

  constructor(readonly canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', { premultipliedAlpha: true, alpha: true, antialias: true, preserveDrawingBuffer: true, stencil: true })
    if (!gl) throw new Error('WebGL2 is not available')
    this.gl = gl
    const compile = (type: number, src: string) => {
      const s = gl.createShader(type)!
      gl.shaderSource(s, src)
      gl.compileShader(s)
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? 'shader')
      return s
    }
    const p = gl.createProgram()!
    gl.attachShader(p, compile(gl.VERTEX_SHADER, VS))
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, FS))
    gl.linkProgram(p)
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'link')
    this.prog = p
    this.loc = {
      pos: gl.getAttribLocation(p, 'aPos'),
      uv: gl.getAttribLocation(p, 'aUv'),
      view: gl.getUniformLocation(p, 'uView')!,
      alpha: gl.getUniformLocation(p, 'uAlpha')!,
      tint: gl.getUniformLocation(p, 'uTint')!,
      tintAmt: gl.getUniformLocation(p, 'uTintAmt')!,
      cut: gl.getUniformLocation(p, 'uCut')!,
      mask: gl.getUniformLocation(p, 'uMask')!,
      useMask: gl.getUniformLocation(p, 'uUseMask')!
    }
  }

  async setModel(model: MbModel, loadImage: (src: string) => Promise<TexImageSource>) {
    this.disposeModel()
    await this.syncModel(model, loadImage)
  }

  setModelRef(model: MbModel) {
    this.model = model
  }

  /** Uploads textures that are missing, drops unused ones and rebuilds every mesh. */
  async syncModel(model: MbModel, loadImage: (src: string) => Promise<TexImageSource>) {
    const gl = this.gl
    this.model = model
    const keys = new Set(model.layers.map((l) => l.image))
    for (const [k, t] of this.textures) {
      if (!keys.has(k)) {
        gl.deleteTexture(t)
        this.textures.delete(k)
      }
    }
    for (const id of [...this.layers.keys()]) {
      if (!model.layers.some((l) => l.id === id)) {
        const old = this.layers.get(id)!
        gl.deleteVertexArray(old.vao)
        gl.deleteBuffer(old.posBuf)
        this.layers.delete(id)
      }
    }
    await Promise.all(
      [...keys].filter((k) => !this.textures.has(k)).map(async (key) => {
        const src = model.images[key]
        if (!src) return
        const img = await loadImage(src)
        const tex = gl.createTexture()!
        gl.bindTexture(gl.TEXTURE_2D, tex)
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img)
        gl.generateMipmap(gl.TEXTURE_2D)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
        this.textures.set(key, tex)
      })
    )
    for (const l of model.layers) this.uploadLayer(l.id)
  }

  /** Rebuild GPU buffers for one layer (after rect edits). */
  uploadLayer(id: string) {
    const gl = this.gl
    const model = this.model
    if (!model) return
    const layer = model.layers.find((l) => l.id === id)
    if (!layer) return
    const old = this.layers.get(id)
    if (old) {
      gl.deleteVertexArray(old.vao)
      gl.deleteBuffer(old.posBuf)
    }
    const mesh = buildMesh(layer)
    const vao = gl.createVertexArray()!
    gl.bindVertexArray(vao)
    const posBuf = gl.createBuffer()!
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf)
    gl.bufferData(gl.ARRAY_BUFFER, mesh.rest, gl.DYNAMIC_DRAW)
    gl.enableVertexAttribArray(this.loc.pos)
    gl.vertexAttribPointer(this.loc.pos, 2, gl.FLOAT, false, 0, 0)
    const uvBuf = gl.createBuffer()!
    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf)
    gl.bufferData(gl.ARRAY_BUFFER, mesh.uv, gl.STATIC_DRAW)
    gl.enableVertexAttribArray(this.loc.uv)
    gl.vertexAttribPointer(this.loc.uv, 2, gl.FLOAT, false, 0, 0)
    const ib = gl.createBuffer()!
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib)
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.index, gl.STATIC_DRAW)
    gl.bindVertexArray(null)
    this.layers.set(id, {
      id,
      mesh,
      vao,
      posBuf,
      count: mesh.index.length,
      indexType: mesh.index instanceof Uint32Array ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT
    })
  }

  disposeModel() {
    const gl = this.gl
    for (const t of this.textures.values()) gl.deleteTexture(t)
    for (const l of this.layers.values()) {
      gl.deleteVertexArray(l.vao)
      gl.deleteBuffer(l.posBuf)
    }
    this.textures.clear()
    this.layers.clear()
    this.model = null
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5)
    const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr))
    const h = Math.max(1, Math.round(this.canvas.clientHeight * dpr))
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w
      this.canvas.height = h
    }
  }

  render(pose: Pose, view: ViewState) {
    const gl = this.gl
    const model = this.model
    this.resize()
    gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    const [r, g, b, a] = this.background
    gl.clearColor(r * a, g * a, b * a, a)
    gl.clear(gl.COLOR_BUFFER_BIT)
    const hasIris = !!model?.layers.some((l) => l.role === 'iris')
    if (hasIris) this.ensureMask()
    if (!model) return
    gl.useProgram(this.prog)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    const cw = this.canvas.clientWidth || 1
    const ch = this.canvas.clientHeight || 1
    const sx = (2 * view.zoom) / cw
    const sy = (-2 * view.zoom) / ch
    gl.uniform4f(this.loc.view, sx, sy, -view.cx * sx, -view.cy * sy)
    gl.activeTexture(gl.TEXTURE0)
    gl.uniform1f(this.loc.cut, 0)
    gl.uniform1f(this.loc.useMask, 0)
    gl.uniform1i(this.loc.mask, 1)
    if (hasIris) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.maskFb)
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    }
    for (const layer of model.layers) {
      if (this.soloLayer && this.soloLayer !== layer.id) continue
      // eye-white masks are never seen: they mark the stencil the irises are clipped to (soloing shows them)
      const mask = layer.role === 'eyeMask' && !this.soloLayer
      const clipped = layer.role === 'iris' && !this.soloLayer
      const alpha = this.soloLayer ? 1 : layerAlpha(layer, pose, model)
      if (alpha <= 0.002) continue
      const gpu = this.layers.get(layer.id)
      const tex = this.textures.get(layer.image)
      if (!gpu || !tex) continue
      deformLayer(model, layer, gpu.mesh, pose)
      gl.bindBuffer(gl.ARRAY_BUFFER, gpu.posBuf)
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, gpu.mesh.out)
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.uniform1f(this.loc.alpha, alpha)
      const hl = this.highlightLayer === layer.id
      gl.uniform3f(this.loc.tint, 1.0, 0.36, 0.12)
      gl.uniform1f(this.loc.tintAmt, hl ? 0.45 : 0)
      gl.bindVertexArray(gpu.vao)
      if (mask) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.maskFb)
        gl.drawElements(gl.TRIANGLES, gpu.count, gpu.indexType, 0)
        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
        continue
      }
      if (clipped) {
        gl.activeTexture(gl.TEXTURE1)
        gl.bindTexture(gl.TEXTURE_2D, this.maskTex)
        gl.activeTexture(gl.TEXTURE0)
        gl.uniform1f(this.loc.useMask, 1)
      }
      gl.drawElements(gl.TRIANGLES, gpu.count, gpu.indexType, 0)
      if (clipped) {
        // unbind at once: a sampler unit still holding the mask while the next mask pass renders into it is a
        // feedback loop, and WebGL then drops that draw (the irises vanished)
        gl.uniform1f(this.loc.useMask, 0)
        gl.activeTexture(gl.TEXTURE1)
        gl.bindTexture(gl.TEXTURE_2D, null)
        gl.activeTexture(gl.TEXTURE0)
      }
    }
    gl.bindVertexArray(null)
  }

  private ensureMask() {
    const gl = this.gl
    const w = this.canvas.width
    const h = this.canvas.height
    if (this.maskTex && this.maskSize[0] === w && this.maskSize[1] === h) return
    if (!this.maskTex) {
      this.maskTex = gl.createTexture()
      this.maskFb = gl.createFramebuffer()
    }
    gl.bindTexture(gl.TEXTURE_2D, this.maskTex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.maskFb)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.maskTex, 0)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    this.maskSize = [w, h]
  }

  /** Current deformed mesh of a layer, for overlays. */
  meshOf(id: string) {
    return this.layers.get(id)?.mesh
  }
}
