import { useEffect, useRef, useState } from 'react'
import { Player } from '../engine/player'
import type { Vec2 } from '../engine/types'
import { broadcast, feedInput, live } from '../live'
import { player, useApp, type CanvasBg } from '../store'
import { Icon } from '../ui'

type HandleKey = 'neck' | 'hip' | 'faceCenter' | 'faceRadius' | 'eyeLine'

export default function CanvasView() {
  const { model, bg, set, showRig, selected, mode } = useApp()
  const wrap = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [zoomPct, setZoomPct] = useState(100)
  const [, force] = useState(0)
  const loadedFor = useRef<string | null>(null)

  // create the player once
  useEffect(() => {
    const p = new Player(canvas.current!, { fit: 0.86 })
    player.current = p
    p.onFrame = (pose) => broadcast(pose)
    const origFrame = p.frame.bind(p)
    p.frame = (dt: number) => {
      feedInput(dt)
      origFrame(dt)
    }
    p.start()
    return () => {
      p.destroy()
      player.current = null
      loadedFor.current = null
    }
  }, [])

  // (re)load when the model identity changes
  useEffect(() => {
    const p = player.current
    if (!p || !model) return
    const key = `${useApp.getState().modelId}:${Object.keys(model.images).join(',')}`
    if (loadedFor.current === key) return
    loadedFor.current = key
    p.load(model).catch((e) => useApp.getState().notify('読み込みに失敗：' + e.message, true))
  }, [model])

  // highlight the selected layer while in layer mode
  useEffect(() => {
    const p = player.current
    if (p) p.renderer.highlightLayer = mode === 'layers' ? selected : null
    // the 配信 tab previews what the stream shows
    if (p) p.framing = mode === 'live' ? live.frame : 'full'
  }, [selected, mode])

  // overlay re-render for rig handles
  useEffect(() => {
    if (!showRig) return
    let raf = 0
    const loop = () => {
      force((x) => x + 1)
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [showRig])

  // wheel zoom + drag pan
  useEffect(() => {
    const el = wrap.current!
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const p = player.current
      if (!p) return
      if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        const f = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015))
        const r = el.getBoundingClientRect()
        p.zoomAt(Math.min(8, Math.max(0.2, p.userZoom * f)), e.clientX - r.left, e.clientY - r.top)
        setZoomPct(Math.round(p.userZoom * 100))
      } else {
        p.userPan.x -= e.deltaX
      }
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    // F: close-up of the face, again: back to the whole figure
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName
      if (e.key.toLowerCase() !== 'f' || e.metaKey || e.ctrlKey || e.altKey || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      const p = player.current
      if (!p) return
      if (p.userZoom > 1.8) {
        p.userZoom = 1
        p.userPan = { x: 0, y: 0 }
      } else p.focusFace()
      setZoomPct(Math.round(p.userZoom * 100))
    }
    window.addEventListener('keydown', onKey)
    return () => {
      el.removeEventListener('wheel', onWheel)
      window.removeEventListener('keydown', onKey)
    }
  }, [])

  const zoomBy = (f: number) => {
    const p = player.current
    if (!p) return
    if (f === 0) {
      p.userZoom = 1
      p.userPan = { x: 0, y: 0 }
    } else p.zoomAt(Math.min(8, Math.max(0.2, p.userZoom * f)))
    setZoomPct(Math.round(p.userZoom * 100))
  }

  const panRef = useRef<{ x: number; y: number } | null>(null)
  const dragHandle = useRef<HandleKey | null>(null)

  const onDown = (e: React.PointerEvent) => {
    if (e.button === 1 || e.altKey || e.button === 2 || (e.target as HTMLElement).tagName === 'CANVAS') {
      panRef.current = { x: e.clientX, y: e.clientY }
      ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    }
  }
  const onMove = (e: React.PointerEvent) => {
    const p = player.current
    if (!p) return
    if (dragHandle.current && model) {
      const r = canvas.current!.getBoundingClientRect()
      const m = p.toModel(e.clientX - r.left, e.clientY - r.top)
      const k = dragHandle.current
      useApp.getState().patchModel((mm) => {
        const rig = mm.rig
        if (k === 'faceRadius') rig.faceRadius = { x: Math.max(10, Math.abs(m.x - rig.faceCenter.x)), y: Math.max(10, Math.abs(m.y - rig.faceCenter.y)) }
        else if (k === 'eyeLine') rig.eyeLine = m.y
        else rig[k] = { x: m.x, y: m.y }
        return mm
      })
      return
    }
    if (panRef.current) {
      p.userPan.x += e.clientX - panRef.current.x
      p.userPan.y += e.clientY - panRef.current.y
      panRef.current = { x: e.clientX, y: e.clientY }
    }
  }
  const onUp = () => {
    panRef.current = null
    dragHandle.current = null
  }

  const fit = () => {
    const p = player.current
    if (!p) return
    p.userZoom = 1
    p.userPan = { x: 0, y: 0 }
    setZoomPct(100)
  }

  const p = player.current
  const handles: { k: HandleKey; at: Vec2; label: string }[] = []
  if (showRig && model && p) {
    const r = model.rig
    handles.push(
      { k: 'faceCenter', at: r.faceCenter, label: '顔の中心' },
      { k: 'faceRadius', at: { x: r.faceCenter.x + r.faceRadius.x, y: r.faceCenter.y + r.faceRadius.y }, label: '顔の大きさ' },
      { k: 'neck', at: r.neck, label: '首（回転の軸）' },
      { k: 'hip', at: r.hip, label: r.plant ? '腰（上半身の軸・下は固定）' : '腰（ゆれの軸）' },
      { k: 'eyeLine', at: { x: r.faceCenter.x - r.faceRadius.x * 1.4, y: r.eyeLine }, label: '目の高さ' }
    )
  }

  const BGS: [CanvasBg, string, string][] = [
    ['dark', '#e3e9f1', '方眼'],
    ['checker', 'repeating-conic-gradient(#dfe5ee 0 25%, #ffffff 0 50%) 0 0 / 12px 12px', '透過'],
    ['light', '#ffffff', '白'],
    ['ink', '#23263b', '暗い色'],
    ['green', '#00b140', 'グリーンバック'],
    ['blue', '#0047bb', 'ブルーバック']
  ]

  return (
    <div
      ref={wrap}
      className={`canvas-wrap bg-${bg}`}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onContextMenu={(e) => e.preventDefault()}
    >
      <canvas ref={canvas} />
      {showRig && p && model && (
        <svg className="overlay">
          {(() => {
            const c = p.toScreen(model.rig.faceCenter.x, model.rig.faceCenter.y)
            const rx = model.rig.faceRadius.x * p.view.zoom
            const ry = model.rig.faceRadius.y * p.view.zoom
            const e = p.toScreen(0, model.rig.eyeLine)
            return (
              <>
                <ellipse cx={c.x} cy={c.y} rx={rx} ry={ry} fill="none" stroke="#2f6fd0" strokeDasharray="4 4" strokeWidth={1.2} opacity={0.8} />
                <line x1={c.x - rx * 1.4} x2={c.x + rx * 1.4} y1={e.y} y2={e.y} stroke="#2f6fd0" strokeWidth={1} opacity={0.5} />
              </>
            )
          })()}
          {handles.map((h) => {
            const s = p.toScreen(h.at.x, h.at.y)
            return (
              <g
                key={h.k}
                className="handle"
                onPointerDown={(e) => {
                  e.stopPropagation()
                  dragHandle.current = h.k
                  ;(e.currentTarget.ownerSVGElement?.parentElement as HTMLElement)?.setPointerCapture(e.pointerId)
                }}
              >
                <circle cx={s.x} cy={s.y} r={9} fill="rgba(47,111,208,0.18)" />
                <circle cx={s.x} cy={s.y} r={4.5} fill="#2f6fd0" stroke="#fff" strokeWidth={1.5} />
                <text x={s.x + 12} y={s.y + 4} fill="#23263b" fontSize={11} fontWeight={600} style={{ paintOrder: 'stroke', stroke: '#ffffff', strokeWidth: 3 }}>
                  {h.label}
                </text>
              </g>
            )
          })}
        </svg>
      )}
      <div className="hud tl">
        <div className="glass">
          <button className="btn ghost icon" title="全体を表示" onClick={fit}>
            <Icon name="fit" />
          </button>
          <button className="btn ghost icon" title="縮小" onClick={() => zoomBy(1 / 1.25)}>
            <Icon name="zoomOut" />
          </button>
          <button className="btn ghost zoomval mono" title="100% に戻す" onClick={() => zoomBy(0)}>
            {zoomPct}%
          </button>
          <button className="btn ghost icon" title="拡大" onClick={() => zoomBy(1.25)}>
            <Icon name="zoomIn" />
          </button>
          <button
            className="btn ghost icon"
            title="顔に寄る（F）"
            onClick={() => {
              player.current?.focusFace()
              setZoomPct(Math.round((player.current?.userZoom ?? 1) * 100))
            }}
          >
            <Icon name="face" />
          </button>
        </div>
        <div className="glass" style={{ gap: 4, padding: '4px 5px' }}>
          {BGS.map(([k, c, label]) => (
            <span key={k} className={`swatch ${bg === k ? 'on' : ''}`} title={label} style={{ background: c }} onClick={() => set({ bg: k })} />
          ))}
        </div>
        <div className="glass">
          <button className={`btn ghost ${showRig ? 'on' : ''}`} title="顔の中心・目の高さなどの基準点を表示して調整" style={showRig ? { color: 'var(--accent-hi)' } : undefined} onClick={() => set({ showRig: !showRig })}>
            <Icon name="crosshair" size={15} />
            基準点
          </button>
        </div>
      </div>
    </div>
  )
}
