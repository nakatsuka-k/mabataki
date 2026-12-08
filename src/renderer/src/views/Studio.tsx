import { useEffect, useRef, useState } from 'react'
import type { MotionName } from '../engine/animator'
import { exportMbtk, exportPsd, importPsd, saveModel } from '../modelio'
import { setCamera, setMic } from '../live'
import { player, useApp, type Mode } from '../store'
import { Icon, Logo, Seg, useDismiss } from '../ui'
import CanvasView from './CanvasView'
import { KeyChips, LangButton, TopBar } from './Home'
import { LayerInspector, LayersPanel, LiveInspector, MotionInspector, MotionPad, setExpression } from './Panels'

const QUICK: { label: string; run: () => void }[] = [
  { label: 'ジャンプ', run: () => player.current?.trigger('jump') },
  { label: 'うなずき', run: () => player.current?.trigger('nod') },
  { label: '首かしげ', run: () => player.current?.trigger('tilt') },
  { label: 'ふりふり', run: () => player.current?.trigger('wiggle') }
]

function Palette() {
  const { model, set, patchModel, notify, keys } = useApp()
  const [q, setQ] = useState('')
  const [busy, setBusy] = useState(false)
  const [reply, setReply] = useState('')
  const ref = useDismiss(true, () => set({ paletteOpen: false }))
  const canAI = !!keys?.anthropic.set || !!keys?.gemini.set
  const ask = async () => {
    if (!q.trim() || !model) return
    if (!canAI) {
      set({ paletteOpen: false, settingsOpen: 'keys' })
      return
    }
    setBusy(true)
    setReply('')
    try {
      const layers = model.layers.map((l) => ({ id: l.id, name: l.name, role: l.role, depth: l.depth, physics: l.physics && { stiffness: l.physics.stiffness, damping: l.physics.damping, amount: l.physics.amount } }))
      const r = await window.mb.ai.assist(q, JSON.stringify(model.rig), JSON.stringify(layers))
      patchModel((m) => {
        if (r.rig && typeof r.rig === 'object') deepMerge(m.rig as unknown as Record<string, unknown>, r.rig)
        for (const lp of r.layers ?? []) {
          const l = m.layers.find((x) => x.id === lp.id)
          if (!l) continue
          if (typeof lp.depth === 'number') l.depth = clamp(lp.depth, -1, 1)
          if (lp.physics && l.physics) Object.assign(l.physics, lp.physics)
        }
        return m
      })
      if (r.motion) player.current?.trigger(r.motion as MotionName)
      setReply(r.reply ?? '調整しました')
      setQ('')
    } catch (e) {
      notify((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="scrim" style={{ placeItems: 'start center' }}>
      <div className="palette" ref={ref}>
        <input
          autoFocus
          placeholder={canAI ? '例：髪をもっとふわっと、首ふりは控えめに' : 'Claude か Gemini のキーを設定すると、言葉で調整できます'}
          value={q}
          disabled={busy}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && ask()}
        />
        {busy && <div className="reply muted">考えています…</div>}
        {reply && <div className="reply">{reply}</div>}
        {!q && !busy && (
          <div className="list">
            {QUICK.map((c) => (
              <div key={c.label} className="item" onClick={c.run}>
                <span>{c.label}</span>
                <span className="muted" style={{ fontSize: 11 }}>
                  プレビュー
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))
function deepMerge(t: Record<string, unknown>, s: Record<string, unknown>) {
  for (const [k, v] of Object.entries(s)) {
    if (!(k in t)) continue
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof t[k] === 'object') deepMerge(t[k] as Record<string, unknown>, v as Record<string, unknown>)
    else if (typeof v === 'number' && typeof t[k] === 'number' && Number.isFinite(v)) t[k] = v
  }
}

function ExportMenu({ onClose }: { onClose: () => void }) {
  const ref = useDismiss(true, onClose)
  const { model, modelId, notify } = useApp()
  if (!model || !modelId) return null
  return (
    <div className="menu export" ref={ref} style={{ right: 0, top: 36 }}>
      <button
        onClick={async () => {
          onClose()
          await saveModel()
          const p = await exportMbtk(model, modelId)
          if (p) notify('書き出しました')
        }}
      >
        <Icon name="box" size={16} />
        <span className="mi">
          <b>Mabataki モデル</b>
          <small>.mbtk</small>
        </span>
      </button>
      <button
        onClick={async () => {
          onClose()
          const p = await exportPsd(model)
          if (p) notify('PSDを書き出しました')
        }}
      >
        <Icon name="layersStack" size={16} />
        <span className="mi">
          <b>レイヤー分けPSD</b>
          <small>Live2D / Photoshop</small>
        </span>
      </button>
      <button
        onClick={() => {
          onClose()
          const inp = document.createElement('input')
          inp.type = 'file'
          inp.accept = '.psd'
          inp.onchange = async () => {
            const f = inp.files?.[0]
            if (!f) return
            try {
              const done = await importPsd(await f.arrayBuffer())
              notify(done.length ? `PSDから ${done.length} 枚のレイヤーを差し替えました` : 'PSDに同じ名前のレイヤーがありませんでした', !done.length)
            } catch (e) {
              notify('PSDを読み込めませんでした：' + (e as Error).message, true)
            }
          }
          inp.click()
        }}
      >
        <Icon name="refresh" size={16} />
        <span className="mi">
          <b>手直ししたPSDを読み込む</b>
          <small>同じ名前のレイヤーを差し替え</small>
        </span>
      </button>
      <button
        onClick={async () => {
          onClose()
          const c = player.current?.renderer.canvas
          if (!c) return
          const blob: Blob = await new Promise((r) => c.toBlob((b) => r(b!), 'image/png'))
          await window.mb.dialog.save(`${model.name}.png`, new Uint8Array(await blob.arrayBuffer()), 'png')
        }}
      >
        <Icon name="image" size={16} />
        <span className="mi">
          <b>いまの姿を PNG で</b>
          <small>透過</small>
        </span>
      </button>
    </div>
  )
}

export default function Studio() {
  const { model, mode, set, dirty, paletteOpen, activeExpr, canUndo, canRedo, undo, redo, platform } = useApp()
  const mod = platform === 'darwin' ? '⌘' : 'Ctrl+'
  const modelId = useApp((s) => s.modelId)
  useEffect(() => useApp.setState({ canUndo: false, canRedo: false }), [modelId])
  const [exportOpen, setExportOpen] = useState(false)
  const nameRef = useRef<HTMLInputElement>(null)

  // autosave a moment after edits
  useEffect(() => {
    if (!dirty) return
    const t = setTimeout(() => saveModel(), 1200)
    return () => clearTimeout(t)
  }, [dirty, model])

  // keyboard + global hotkeys
  useEffect(() => {
    const act = (a: string) => {
      const p = player.current
      const m = useApp.getState().model
      if (!p || !m) return
      if (a.startsWith('expr:')) {
        const i = parseInt(a.slice(5), 10)
        if (i === 0) return setExpression(null)
        const e = m.expressions[i - 1]
        if (e) setExpression(useApp.getState().activeExpr === e.name ? null : e.name)
        return
      }
      if (a === 'hop') useApp.getState().set({ hopping: !useApp.getState().hopping })
      p.trigger(a as MotionName)
    }
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        set({ paletteOpen: true })
        return
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        if (e.shiftKey) useApp.getState().redo()
        else useApp.getState().undo()
        return
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault()
        useApp.getState().redo()
        return
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        saveModel()
        return
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const map: Record<string, string> = { ' ': 'jump', h: 'hop', n: 'nod', t: 'tilt', w: 'wiggle', b: 'surprise', s: 'shake' }
      const k = e.key.toLowerCase()
      if (map[k]) {
        e.preventDefault()
        act(map[k])
      } else if (/^[0-9]$/.test(k)) act(`expr:${k}`)
    }
    window.addEventListener('keydown', onKey)
    const off = window.mb.on('hotkey', (a) => act(a as string))
    return () => {
      window.removeEventListener('keydown', onKey)
      off()
    }
  }, [set])

  // stop devices when leaving the studio
  useEffect(
    () => () => {
      setCamera(false)
      setMic(false)
      window.mb.live.setModel(null)
    },
    []
  )

  if (!model) return null
  void activeExpr

  return (
    <div className="studio">
      <TopBar>
        <button
          className="btn ghost icon nodrag"
          title="ホームへ"
          onClick={async () => {
            await saveModel()
            set({ view: 'home', model: null, modelId: null })
          }}
        >
          <Icon name="back" />
        </button>
        <Logo />
        <input
          ref={nameRef}
          className="input nodrag"
          style={{ width: 180, height: 28, background: 'transparent', borderColor: 'transparent', fontWeight: 700, fontSize: 13.5 }}
          value={model.name}
          onFocus={(e) => (e.target.style.borderColor = '')}
          onChange={(e) => useApp.getState().patchModel((m) => ({ ...m, name: e.target.value }))}
        />
        <div className="row nodrag" style={{ gap: 2 }}>
          <button className="btn ghost icon" title={`元に戻す（${mod}Z）`} disabled={!canUndo} onClick={undo}>
            <Icon name="undo" />
          </button>
          <button className="btn ghost icon" title={`やり直す（${mod}⇧Z）`} disabled={!canRedo} onClick={redo}>
            <Icon name="redo" />
          </button>
        </div>
        <span className={`savestate ${dirty ? 'dirty' : ''}`}>
          {dirty ? '未保存' : (
            <>
              <Icon name="check" size={12} stroke={2.2} /> 保存済み
            </>
          )}
        </span>
        <div className="spacer" />
        <div className="nodrag">
          <Seg<Mode>
            value={mode}
            onChange={(v) => set({ mode: v })}
            options={[
              [
                'layers',
                <>
                  <Icon name="layers" size={14} /> パーツ
                </>
              ],
              [
                'motion',
                <>
                  <Icon name="motion" size={14} /> 動き
                </>
              ],
              [
                'live',
                <>
                  <Icon name="live" size={14} /> 配信
                </>
              ]
            ]}
          />
        </div>
        <div className="spacer" />
        <KeyChips />
        <button className="btn nodrag" onClick={() => set({ paletteOpen: true })} title="言葉で調整（⌘K）">
          <Icon name="spark" size={14} /> アシスタント <span className="kbd">⌘K</span>
        </button>
        <div className="nodrag" style={{ position: 'relative' }}>
          <button className="btn" onClick={() => setExportOpen(true)}>
            <Icon name="download" size={14} /> 書き出し
          </button>
          {exportOpen && <ExportMenu onClose={() => setExportOpen(false)} />}
        </div>
        <LangButton />
        <button className="btn ghost icon nodrag" title="設定" onClick={() => set({ settingsOpen: true })}>
          <Icon name="gear" />
        </button>
      </TopBar>
      <div className="studio-body">
        {mode === 'layers' && <LayersPanel />}
        <div style={{ position: 'relative', flex: 1, minWidth: 0, display: 'flex' }}>
          <CanvasView />
          <MotionPad />
        </div>
        <aside className="inspector">
          {mode === 'layers' && <LayerInspector />}
          {mode === 'motion' && <MotionInspector />}
          {mode === 'live' && <LiveInspector />}
        </aside>
      </div>
      {paletteOpen && <Palette />}
    </div>
  )
}
