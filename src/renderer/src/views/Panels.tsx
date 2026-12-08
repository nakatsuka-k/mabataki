import { useEffect, useRef, useState } from 'react'
import type { MotionName } from '../engine/animator'
import type { LayerRole, MbLayer, RigConfig } from '../engine/types'
import { live, setCamera, setMic } from '../live'
import { loadGen, redrawParts, REDRAWABLE, runExpression } from '../pipeline/run'
import { openModel, saveModel } from '../modelio'
import { player, useApp } from '../store'
import { Hint, Icon, Slider, Toggle } from '../ui'

const ROLE_LABEL: Record<LayerRole, string> = {
  body: '体',
  legs: '下半身',
  arm: '腕',
  wing: '翼',
  tail: 'しっぽ',
  hairBack: '後ろ髪',
  hairAcc: '頭の飾り',
  face: '顔',
  eye: '目',
  eyeClosed: '目閉じ',
  eyeMask: '白目（瞳の範囲）',
  iris: '瞳',
  mouth: '口',
  mouthHalf: '口・半開き',
  mouthOpen: '口・開き',
  expression: '表情',
  hairFront: '前髪',
  extra: 'その他'
}

/* ------------------------------------------------------------------ drawn parts */

/**
 * The parts the image model drew for this model (kept in its folder), how well each fits the illustration, and a way
 * to have single parts drawn again and the model rebuilt from them.
 */
/** Small preview of a drawn part with its green/magenta backdrop taken out. */
async function keyedThumb(blob: Blob, key: 'green' | 'magenta') {
  const bmp = await createImageBitmap(blob)
  const s = 240 / Math.max(bmp.width, bmp.height)
  const c = new OffscreenCanvas(Math.round(bmp.width * s), Math.round(bmp.height * s))
  const ctx = c.getContext('2d', { willReadFrequently: true })!
  ctx.drawImage(bmp, 0, 0, c.width, c.height)
  bmp.close()
  const im = ctx.getImageData(0, 0, c.width, c.height)
  const d = im.data
  for (let i = 0; i < d.length; i += 4) {
    const dom = key === 'green' ? d[i + 1] - Math.max(d[i], d[i + 2]) : Math.min(d[i], d[i + 2]) - d[i + 1]
    if (dom > 40) d[i + 3] = Math.max(0, 255 - (dom - 40) * 6)
  }
  ctx.putImageData(im, 0, 0)
  return URL.createObjectURL(await c.convertToBlob({ type: 'image/png' }))
}

function GeneratedParts() {
  const { model, modelId, keys, set, notify, dirty } = useApp()
  const [thumbs, setThumbs] = useState<Record<string, string> | null>(null)
  const [q, setQ] = useState<Record<string, number>>({})
  const [pick, setPick] = useState<string[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [none, setNone] = useState(false)
  useEffect(() => {
    if (!modelId) return
    let alive = true
    setThumbs(null)
    setNone(false)
    loadGen(modelId).then((g) => {
      if (!alive) return
      if (!g) return setNone(true)
      const kinds = ['nohair', ...REDRAWABLE.map((r) => r.kind)]
      Promise.all(
        kinds.map(async (k) => {
          // the front hair shows the candidate the build used
          const b = k === 'hairFront' && g.pick === 'keep' && g.blobs.hairFrontAlt ? g.blobs.hairFrontAlt : g.blobs[k]
          return [k, b ? await keyedThumb(b, g.key) : null] as const
        })
      ).then((list) => {
        if (!alive) return
        setThumbs(Object.fromEntries(list.filter(([, u]) => u)) as Record<string, string>)
        setQ(g.q ?? {})
      })
    })
    return () => {
      alive = false
    }
  }, [modelId, model?.updatedAt])
  if (!model || !modelId) return null
  if (none)
    return (
      <div className="section">
        <h3>
          <span className="ht">
            <Icon name="layersStack" size={14} /> AIが描いたパーツ
          </span>
        </h3>
        <p className="muted small">AIが描いたパーツが無いモデルです。画像AIのキーを設定して作り直すと、パーツごとに描き直せます</p>
      </div>
    )
  if (!thumbs) return null
  const redraw = async () => {
    if (!pick.length) return
    if (!keys?.gemini.set && !keys?.openai.set) {
      set({ settingsOpen: 'keys' })
      return
    }
    try {
      if (dirty) await saveModel()
      const cur = useApp.getState().model!
      const res = await redrawParts(modelId, cur, pick, setBusy)
      const bin: Record<string, Uint8Array> = {}
      for (const [rel, blob] of Object.entries(res.files)) bin[rel] = new Uint8Array(await blob.arrayBuffer())
      const disk = { ...res.model, images: Object.fromEntries(Object.keys(res.model.images).map((k) => [k, `images/${k}.png`])) }
      await window.mb.models.write(modelId, JSON.stringify(disk, null, 1), bin)
      await openModel(modelId)
      set({ mode: 'layers' })
      const names = REDRAWABLE.filter((r) => pick.includes(r.kind) && !res.kept.includes(r.kind)).map((r) => r.label)
      const kept = REDRAWABLE.filter((r) => res.kept.includes(r.kind)).map((r) => r.label)
      notify(
        names.length
          ? `${names.join('・')}を描き直して組み直しました${kept.length ? `（${kept.join('・')}は前の方が合っていたので元のまま）` : ''}`
          : `${kept.join('・')}は描き直した方が元の絵と合わなかったので、元のままにしました。もう一度試せます。`
      )
      setPick([])
    } catch (e) {
      notify((e as Error).message, true)
    } finally {
      setBusy(null)
    }
  }
  const grade = (v?: number) => (v == null ? null : v >= 0.9 ? 'good' : v >= 0.8 ? 'ok' : 'bad')
  return (
    <div className="section">
      <h3>
        <span className="ht">
          <Icon name="layersStack" size={14} /> AIが描いたパーツ
          <Hint text="% は元の絵と重なっている割合。ずれたパーツを選んで描き直すと、そのパーツだけ描き直して組み直します" />
        </span>
      </h3>
      <div className="genparts">
        {thumbs.nohair && (
          <figure className="gp fixed" title="髪なしの土台は、顔・目・口・表情の元になるため、ここでは描き直せません">
            <img src={thumbs.nohair} alt="" />
            <figcaption>髪なしの土台</figcaption>
          </figure>
        )}
        {REDRAWABLE.filter((r) => thumbs[r.kind]).map((r) => {
          const v = q[r.q]
          const on = pick.includes(r.kind)
          return (
            <figure key={r.kind} className={`gp ${on ? 'on' : ''}`} onClick={() => !busy && setPick((p) => (on ? p.filter((x) => x !== r.kind) : [...p, r.kind]))}>
              <img src={thumbs[r.kind]} alt="" />
              {v != null && (
                <span className={`qv ${grade(v)}`} title="元の絵と重なっている割合">
                  {Math.round(v * 100)}%
                </span>
              )}
              {on && (
                <span className="gpcheck">
                  <Icon name="check" size={11} stroke={2.4} />
                </span>
              )}
              <figcaption title={r.label}>{r.label}</figcaption>
            </figure>
          )
        })}
      </div>
      <button className={`btn ${pick.length ? 'primary' : ''}`} style={{ width: '100%', marginTop: 10 }} disabled={!pick.length || !!busy} onClick={redraw}>
        <Icon name="refresh" size={14} />
        {busy ?? (pick.length ? `選んだ ${pick.length} 枚を描き直す` : '描き直すパーツを選ぶ')}
      </button>
    </div>
  )
}

/* ------------------------------------------------------------------ layers */

const GROUPS: { id: string; label: string; icon: string; roles: LayerRole[] }[] = [
  { id: 'hair', label: '髪', icon: 'hair', roles: ['hairFront', 'hairAcc', 'hairBack'] },
  { id: 'face', label: '顔', icon: 'face', roles: ['face', 'eye', 'eyeClosed', 'eyeMask', 'iris', 'mouth', 'mouthHalf', 'mouthOpen'] },
  { id: 'expr', label: '表情', icon: 'smile', roles: ['expression'] },
  { id: 'body', label: '体', icon: 'shirt', roles: ['arm', 'body', 'legs', 'wing', 'tail', 'extra'] }
]

export function LayersPanel() {
  const { model, selected, set, patchModel } = useApp()
  // expressions are many small overlays nobody edits one by one: folded until asked for
  const [open, setOpen] = useState<Record<string, boolean>>({ hair: true, face: true, expr: false, body: true })
  if (!model) return null
  const list = [...model.layers].reverse()
  const setVisible = (ids: string[], v: boolean) =>
    patchModel((m) => {
      for (const l of m.layers) if (ids.includes(l.id)) l.visible = v
      return m
    })
  return (
    <aside className="leftbar">
      <div className="panel-head">
        <span>レイヤー</span>
        <span className="mono">{model.layers.length}</span>
      </div>
      <div className="layers">
        {GROUPS.map((g) => {
          const items = list.filter((l) => g.roles.includes(l.role))
          if (!items.length) return null
          const shown = items.filter((l) => l.visible).length
          const isOpen = open[g.id] || items.some((l) => l.id === selected)
          return (
            <div key={g.id} className="lgroup">
              <div className={`lghead ${isOpen ? 'open' : ''}`} onClick={() => setOpen((o) => ({ ...o, [g.id]: !isOpen }))}>
                <Icon name="chev" size={12} />
                <Icon name={g.icon} size={14} />
                <span className="lgname">{g.label}</span>
                <span className="lgcount mono">{items.length}</span>
                <button
                  className="eye"
                  title={shown ? 'まとめて隠す' : 'まとめて表示'}
                  onClick={(e) => {
                    e.stopPropagation()
                    setVisible(
                      items.map((l) => l.id),
                      !shown
                    )
                  }}
                >
                  <Icon name={shown ? 'eye' : 'eyeOff'} size={14} />
                </button>
              </div>
              {isOpen &&
                items.map((l) => (
                  <div key={l.id} className={`layer ${selected === l.id ? 'sel' : ''} ${l.visible ? '' : 'hidden'}`} onClick={() => set({ selected: selected === l.id ? null : l.id })}>
                    <div className="lt" style={{ backgroundImage: `url("${model.images[l.image]}")` }} />
                    <div style={{ minWidth: 0 }}>
                      <div className="ln" title={l.name}>
                        {l.role === 'expression' ? l.name.replace(/^表情：/, '') : l.name}
                      </div>
                      <div className="lr">
                        {ROLE_LABEL[l.role]}
                        {l.physics || l.clump ? ' · 揺れ' : l.pin ? ' · 房に固定' : ''}
                      </div>
                    </div>
                    <button
                      className="eye"
                      title={l.visible ? '隠す' : '表示'}
                      onClick={(e) => {
                        e.stopPropagation()
                        setVisible([l.id], !l.visible)
                      }}
                    >
                      <Icon name={l.visible ? 'eye' : 'eyeOff'} size={14} />
                    </button>
                  </div>
                ))}
            </div>
          )
        })}
      </div>
    </aside>
  )
}

export function LayerInspector() {
  const { model, selected, patchModel, set, pending, notify } = useApp()
  const fileRef = useRef<HTMLInputElement>(null)
  if (!model) return null
  const layer = model.layers.find((l) => l.id === selected)
  if (!layer)
    return (
      <>
        <GeneratedParts />
        <div className="section">
          <h3>
            <span className="ht">
              <Icon name="layers" size={14} /> レイヤー
            </span>
          </h3>
          <p className="muted small">左の一覧から選ぶと、奥行きや揺れを調整できます</p>
        </div>
      </>
    )
  const upd = (fn: (l: MbLayer) => void, structural = false) =>
    patchModel(
      (m) => {
        fn(m.layers.find((x) => x.id === layer.id)!)
        return m
      },
      { structural }
    )
  const idx = model.layers.findIndex((l) => l.id === layer.id)
  const move = (d: number) =>
    patchModel(
      (m) => {
        const i = m.layers.findIndex((l) => l.id === layer.id)
        const j = i + d
        if (j < 0 || j >= m.layers.length) return m
        const [x] = m.layers.splice(i, 1)
        m.layers.splice(j, 0, x)
        return m
      },
      { structural: false }
    )

  return (
    <>
      <div className="section">
        <h3>
          {layer.name}
          <small>{ROLE_LABEL[layer.role]}</small>
        </h3>
        <div className="stack">
          <div className="field">
            <label>名前</label>
            <input className="input" value={layer.name} onChange={(e) => upd((l) => (l.name = e.target.value))} />
          </div>
          <Slider name="不透明度" value={layer.opacity} min={0} max={1} onChange={(v) => upd((l) => (l.opacity = v))} fmt={(v) => `${Math.round(v * 100)}%`} />
          <Slider name="奥行き（首ふりの立体感）" value={layer.depth} min={-1} max={1} onChange={(v) => upd((l) => (l.depth = v))} />
          <div className="row between">
            <span className="label">動きのグループ</span>
            <select className="select" style={{ width: 120 }} value={layer.group} onChange={(e) => upd((l) => (l.group = e.target.value as MbLayer['group']))}>
              <option value="head">頭</option>
              <option value="body">体</option>
              <option value="root">全体</option>
              <option value="legs">下半身（床に立つ）</option>
            </select>
          </div>
        </div>
      </div>
      <div className="section">
        <h3>
          髪の揺れ
          <Toggle
            on={!!layer.physics}
            onChange={(on) =>
              upd((l) => {
                if (!on) delete l.physics
                else {
                  const r = l.rect
                  l.physics = { chains: [{ root: { x: r.x + r.w / 2, y: r.y }, length: r.h, anchorX: r.x + r.w / 2 }], stiffness: 0.5, damping: 0.5, amount: 1 }
                }
              }, true)
            }
          />
        </h3>
        {layer.physics && (
          <div className="stack">
            <Slider name="かたさ" value={layer.physics.stiffness} min={0} max={1} onChange={(v) => upd((l) => (l.physics!.stiffness = v))} />
            <Slider name="おさまり" value={layer.physics.damping} min={0} max={1} onChange={(v) => upd((l) => (l.physics!.damping = v))} />
            <Slider name="揺れ幅" value={layer.physics.amount} min={0} max={2} onChange={(v) => upd((l) => (l.physics!.amount = v))} />
          </div>
        )}
      </div>
      <div className="section">
        <h3>操作</h3>
        <div className="row" style={{ flexWrap: 'wrap' }}>
          <button className="btn" onClick={() => move(1)} disabled={idx >= model.layers.length - 1}>
            <Icon name="up" size={14} /> 前へ
          </button>
          <button className="btn" onClick={() => move(-1)} disabled={idx <= 0}>
            <Icon name="down" size={14} /> 後ろへ
          </button>
          <button className="btn" onClick={() => fileRef.current?.click()}>
            画像を差し替え
          </button>
          <button
            className="btn danger"
            onClick={() => {
              if (!confirm(`「${layer.name}」を削除しますか？`)) return
              patchModel((m) => ({ ...m, layers: m.layers.filter((l) => l.id !== layer.id) }), { structural: true })
              set({ selected: null })
            }}
          >
            <Icon name="trash" size={14} />
          </button>
        </div>
        <input
          ref={fileRef}
          type="file"
          accept="image/png"
          hidden
          onChange={async (e) => {
            const f = e.target.files?.[0]
            e.target.value = ''
            if (!f) return
            const bmp = await createImageBitmap(f)
            const key = `${layer.id}-${Date.now().toString(36)}`
            const url = URL.createObjectURL(f)
            set({ pending: { ...pending, [`images/${key}.png`]: f } })
            patchModel(
              (m) => {
                m.images[key] = url
                const l = m.layers.find((x) => x.id === layer.id)!
                l.image = key
                // same size as the model canvas -> place at origin; otherwise keep the old position
                if (bmp.width === m.width && bmp.height === m.height) l.rect = { x: 0, y: 0, w: bmp.width, h: bmp.height }
                else l.rect = { ...l.rect, w: bmp.width, h: bmp.height }
                return m
              },
              { structural: true }
            )
            notify('画像を差し替えました')
          }}
        />
      </div>
    </>
  )
}

/* ------------------------------------------------------------------ motion */

export function MotionInspector() {
  const { model, patchModel, modelId, notify, set, pending, keys } = useApp()
  const [busy, setBusy] = useState(false)
  const [exprText, setExprText] = useState('')
  const [xy, setXy] = useState({ x: 0.5, y: 0.5 })
  if (!model) return null
  const r = model.rig
  const rig = (fn: (r: RigConfig) => void) =>
    patchModel((m) => {
      fn(m.rig)
      return m
    })

  const addExpression = async () => {
    const name = exprText.trim()
    if (!name || !modelId) return
    if (!keys?.gemini.set && !keys?.openai.set) {
      set({ settingsOpen: 'keys' })
      return
    }
    setBusy(true)
    try {
      const [src, lab] = await Promise.all([
        fetch(`mbfile://models/${modelId}/source.png`).then((x) => x.blob()),
        fetch(`mbfile://models/${modelId}/labels.png`).then((x) => x.blob())
      ])
      const res = await runExpression(model, src, lab, name)
      if (!res.length) throw new Error('表情の違いが見つかりませんでした。別の言い方で試してください。')
      const files = Object.fromEntries(res.map((r) => [`images/${r.meta.id}.png`, r.png]))
      set({ pending: { ...pending, ...files } })
      patchModel(
        (m) => {
          for (const r of res) {
            const key = r.meta.id
            m.images[key] = URL.createObjectURL(r.png)
            const hf = m.layers.findIndex((l) => l.role === 'hairFront')
            const layer = { ...r.meta, expression: name, image: key }
            if (hf >= 0) m.layers.splice(hf, 0, layer)
            else m.layers.push(layer)
          }
          m.expressions.push({ name, key: String(m.expressions.length + 1) })
          return m
        },
        { structural: true }
      )
      setExprText('')
      notify(`表情「${name}」を追加しました`)
    } catch (e) {
      notify((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }

  const onPad = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.buttons !== 1 && e.type !== 'pointerdown') return
    const b = e.currentTarget.getBoundingClientRect()
    const x = Math.min(1, Math.max(0, (e.clientX - b.left) / b.width))
    const y = Math.min(1, Math.max(0, (e.clientY - b.top) / b.height))
    setXy({ x, y })
    live.manual = { ...live.manual, yaw: (x - 0.5) * 2, pitch: (y - 0.5) * 2 }
  }

  return (
    <>
      <div className="section">
        <h3>
          <span className="ht">
            <Icon name="cursor" size={14} /> 向きを試す <Hint text="ドラッグで向きを変えます。ダブルクリックで正面に戻ります" />
          </span>
        </h3>
        <div
          className="xy"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId)
            onPad(e)
          }}
          onPointerMove={onPad}
          onDoubleClick={() => {
            setXy({ x: 0.5, y: 0.5 })
            live.manual = { ...live.manual, yaw: 0, pitch: 0 }
          }}
        >
          <i style={{ left: `${xy.x * 100}%`, top: `${xy.y * 100}%` }} />
        </div>
        {/* the nine directions, to check a model at its turn limits in one click (Keshin2D's 9方向) */}
        <div className="nine">
          {[-1, 0, 1].flatMap((py) =>
            [-1, 0, 1].map((px) => (
              <button
                key={`${px},${py}`}
                className={`btn ${Math.round((xy.x - 0.5) * 2) === px && Math.round((xy.y - 0.5) * 2) === py ? 'on' : ''}`}
                title={['左上', '上', '右上', '左', '正面', '右', '左下', '下', '右下'][(py + 1) * 3 + px + 1]}
                onClick={() => {
                  setXy({ x: 0.5 + px / 2, y: 0.5 + py / 2 })
                  live.manual = { ...live.manual, yaw: px, pitch: py }
                }}
              >
                {['↖', '↑', '↗', '←', '・', '→', '↙', '↓', '↘'][(py + 1) * 3 + px + 1]}
              </button>
            ))
          )}
        </div>
      </div>
      <div className="section">
        <h3>
          <span className="ht">
            <Icon name="face" size={14} /> 頭
          </span>
        </h3>
        <Slider name="左右の向き" value={r.head.yaw} min={0} max={2} onChange={(v) => rig((x) => (x.head.yaw = v))} />
        <Slider name="上下の向き" value={r.head.pitch} min={0} max={2} onChange={(v) => rig((x) => (x.head.pitch = v))} />
        <Slider name="かしげ角度" value={r.head.roll} min={0} max={30} step={0.5} onChange={(v) => rig((x) => (x.head.roll = v))} fmt={(v) => `${v.toFixed(0)}°`} />
        <Slider name="立体感" value={r.head.parallax} min={0} max={2} onChange={(v) => rig((x) => (x.head.parallax = v))} />
      </div>
      <div className="section">
        <h3>
          <span className="ht">
            <Icon name="wiggle" size={14} /> 髪
          </span>
        </h3>
        <Slider name="かたさ" value={r.hair.stiffness} min={0} max={1} onChange={(v) => rig((x) => (x.hair.stiffness = v))} />
        <Slider name="おさまり" value={r.hair.damping} min={0} max={1} onChange={(v) => rig((x) => (x.hair.damping = v))} />
        <Slider name="揺れ幅" value={r.hair.amount} min={0} max={2} onChange={(v) => rig((x) => (x.hair.amount = v))} />
        <Slider name="そよ風" value={r.hair.wind} min={0} max={1} onChange={(v) => rig((x) => (x.hair.wind = v))} />
      </div>
      <div className="section">
        <h3>
          <span className="ht">
            <Icon name="user" size={14} /> 体と呼吸
          </span>
        </h3>
        <Slider name="体のゆれ" value={r.body.sway} min={0} max={2} onChange={(v) => rig((x) => (x.body.sway = v))} />
        <Slider name="頭への追従" value={r.body.follow} min={0} max={1} onChange={(v) => rig((x) => (x.body.follow = v))} />
        <Slider name="呼吸の大きさ" value={r.breath.amount} min={0} max={2} onChange={(v) => rig((x) => (x.breath.amount = v))} />
        <Slider name="呼吸の速さ" value={r.breath.speed} min={0.3} max={2} onChange={(v) => rig((x) => (x.breath.speed = v))} />
        {model.layers.some((l) => l.arm) && (
          <Slider name="腕のゆれ" value={r.arms ?? 1} min={0} max={2} onChange={(v) => rig((x) => (x.arms = v))} />
        )}
        <div className="row between" style={{ marginTop: 4 }}>
          <span className="label">
            足を床につける <Hint text="全身の絵向け。腰より下は動かさず、上半身だけが腰を軸に揺れます。軸の高さは「基準点」の「腰」で調整できます" />
          </span>
          <Toggle on={!!r.plant} onChange={(v) => rig((x) => (x.plant = v))} />
        </div>
      </div>
      <div className="section">
        <h3>
          <span className="ht">
            <Icon name="jump" size={14} /> ジャンプ
          </span>
        </h3>
        <Slider name="高さ" value={r.bounce.height} min={0} max={2} onChange={(v) => rig((x) => (x.bounce.height = v))} />
        <Slider name="つぶれ・伸び" value={r.bounce.squash} min={0} max={2} onChange={(v) => rig((x) => (x.bounce.squash = v))} />
        <Slider name="声で跳ねる" value={r.voiceHop} min={0} max={2} onChange={(v) => rig((x) => (x.voiceHop = v))} fmt={(v) => (v === 0 ? 'オフ' : v.toFixed(2))} />
      </div>
      <div className="section">
        <h3>
          <span className="ht">
            <Icon name="pause" size={14} /> 待機モーション
          </span>
        </h3>
        <Slider name="ゆらぎ" value={r.idle.motion} min={0} max={2} onChange={(v) => rig((x) => (x.idle.motion = v))} />
        <Slider name="まばたき間隔（最短）" value={r.idle.blinkMin} min={0.8} max={6} step={0.1} onChange={(v) => rig((x) => (x.idle.blinkMin = Math.min(v, x.idle.blinkMax)))} fmt={(v) => `${v.toFixed(1)}s`} />
        <Slider name="まばたき間隔（最長）" value={r.idle.blinkMax} min={1.5} max={10} step={0.1} onChange={(v) => rig((x) => (x.idle.blinkMax = Math.max(v, x.idle.blinkMin)))} fmt={(v) => `${v.toFixed(1)}s`} />
      </div>
      <div className="section">
        <h3>
          <span className="ht">
            <Icon name="smile" size={14} /> 表情 <small>{model.expressions.length}</small>
            <Hint text="画像AIに表情だけ描き替えさせ、違う部分だけをレイヤーにします" />
          </span>
        </h3>
        <div className="stack">
          {model.expressions.map((e, i) => (
            <div key={e.name} className="row between">
              <span>{e.name}</span>
              <span className="row" style={{ gap: 6 }}>
                <span className="kbd">{i + 1}</span>
                <button
                  className="btn ghost icon"
                  title="削除"
                  onClick={() =>
                    patchModel(
                      (m) => {
                        m.expressions = m.expressions.filter((x) => x.name !== e.name)
                        m.layers = m.layers.filter((l) => !(l.role === 'expression' && l.expression === e.name))
                        return m
                      },
                      { structural: true }
                    )
                  }
                >
                  <Icon name="trash" size={13} />
                </button>
              </span>
            </div>
          ))}
          <div className="row">
            <input
              className="input"
              placeholder="例：ドヤ顔、眠そう、照れ笑い"
              value={exprText}
              disabled={busy}
              onChange={(e) => setExprText(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && addExpression()}
            />
            <button className="btn primary" disabled={busy || !exprText.trim()} onClick={addExpression}>
              {busy ? '生成中…' : '追加'}
            </button>
          </div>

        </div>
      </div>
    </>
  )
}

/* ------------------------------------------------------------------ live */

export function LiveInspector() {
  const { model, modelId, settings, camOn, micOn, set, notify } = useApp()
  const [status, setStatus] = useState<{ port: number; clients: number; onAir: string | null; overlay: boolean } | null>(null)
  const [level, setLevel] = useState(0)
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  const [gate, setGate] = useState(live.voice.gate)
  const [micMouth, setMicMouth] = useState(live.micMouth)
  const [idleMode, setIdleMode] = useState(live.idleMode)
  const [frame, setFrame] = useState(live.frame)
  const [vowels, setVowels] = useState(live.voice.vowelShapes)
  const [sens, setSens] = useState(1)
  const videoBox = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const t = setInterval(async () => setStatus(await window.mb.live.status()), 1000)
    window.mb.live.status().then(setStatus)
    navigator.mediaDevices.enumerateDevices().then(setDevices)
    let raf = 0
    const loop = () => {
      setLevel(live.level)
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => {
      clearInterval(t)
      cancelAnimationFrame(raf)
    }
  }, [])

  useEffect(() => {
    const box = videoBox.current
    const v = live.face?.video
    if (!box || !v || !camOn) return
    v.className = settings?.mirror ? 'mirror' : ''
    box.prepend(v)
    return () => {
      if (v.parentElement === box) box.removeChild(v)
    }
  }, [camOn, settings?.mirror])

  useEffect(() => {
    if (modelId) window.mb.live.setModel(modelId)
  }, [modelId])

  const url = status ? `http://127.0.0.1:${status.port}/` : ''
  const saveSetting = async (patch: object) => {
    const r = await window.mb.settings.set(patch)
    if (r.settings) set({ settings: r.settings })
  }

  return (
    <>
      <div className="section">
        <h3>
          <span className="ht">
            <Icon name="live" size={14} /> OBS に出す
            <Hint text="OBS の「ソース ＋ → ブラウザ」にURLを貼り、幅 1080・高さ 1920 などに。背景は透明、保存するとすぐ反映されます" />
          </span>
          <span className="row" style={{ gap: 6, fontWeight: 500, fontSize: 11 }}>
            <span className={`dot ${status?.clients ? 'live' : ''}`} />
            {status?.clients ? `${status.clients} 件接続中` : '未接続'}
          </span>
        </h3>
        <div className="stack">
          <div className="copybox">
            <code>{url}</code>
            <button
              className="btn icon"
              title="コピー"
              onClick={() => {
                navigator.clipboard.writeText(url)
                notify('URLをコピーしました')
              }}
            >
              <Icon name="copy" size={14} />
            </button>
          </div>
          <div className="row between">
            <span className="label">
              映す範囲 <Hint text="配信に映す範囲。全身の絵でも、上半身だけを大きく映せます（腰より下は画面の外に）" />
            </span>
          </div>
          <div className="seg full">
            {(
              [
                ['full', '全身', 'user'],
                ['bust', '上半身', 'shirt'],
                ['face', '顔', 'face']
              ] as const
            ).map(([k, label, icon]) => (
              <button
                key={k}
                className={frame === k ? 'on' : ''}
                onClick={() => {
                  live.frame = k
                  setFrame(k)
                  if (player.current) player.current.framing = k
                  saveSetting({ frame: k })
                }}
              >
                <Icon name={icon} size={13} /> {label}
              </button>
            ))}
          </div>
          <button
            className="btn"
            onClick={() => (status?.overlay ? window.mb.live.closeOverlay() : modelId && window.mb.live.openOverlay(modelId))}
          >
            <Icon name="window" size={14} />
            {status?.overlay ? 'オーバーレイ窓を閉じる' : 'デスクトップに透過窓で出す'}
          </button>
        </div>
      </div>
      <div className="section">
        <h3>
          <span className="ht">
            <Icon name="cursor" size={14} /> カメラが無いとき
          </span>
        </h3>
        <div className="seg full">
          {(
            [
              ['mouse', 'マウス', 'cursor'],
              ['auto', 'おまかせ', 'wand'],
              ['off', '止める', 'pause']
            ] as const
          ).map(([k, label, icon]) => (
            <button
              key={k}
              className={idleMode === k ? 'on' : ''}
              style={{ flex: 1, padding: '0 4px', whiteSpace: 'nowrap' }}
              onClick={() => {
                live.idleMode = k
                setIdleMode(k)
                if (k !== 'auto') player.current?.animator?.setExpression(null)
                saveSetting({ idleMode: k })
              }}
            >
              <Icon name={icon} size={14} /> {label}
            </button>
          ))}
        </div>
        <p className="muted small" style={{ marginTop: 8 }}>
          {idleMode === 'mouse' ? 'カーソルを目で追う' : idleMode === 'auto' ? '見回す・表情・うなずきを自動で' : 'まばたきと呼吸だけ'}
        </p>
      </div>
      <div className="section">
        <h3>
          <span className="ht">
            <Icon name="camera" size={14} /> カメラで動かす
          </span>
          <Toggle on={camOn} onChange={(v) => setCamera(v)} />
        </h3>
        <div className="stack">
          {camOn && (
            <div className="cam" ref={videoBox}>
              <span className="badge chip">
                <span className={`dot ${live.lastFace?.found ? 'ok' : ''}`} />
                {live.lastFace?.found ? '顔を検出中' : '顔を探しています'}
              </span>
            </div>
          )}
          <select className="select" value={settings?.cameraId ?? ''} onChange={(e) => saveSetting({ cameraId: e.target.value })}>
            <option value="">既定のカメラ</option>
            {devices
              .filter((d) => d.kind === 'videoinput')
              .map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label || 'カメラ'}
                </option>
              ))}
          </select>
          <div className="row">
            <button className="btn" disabled={!camOn} onClick={() => live.face?.calibrate()}>
              いまの顔を正面にする
            </button>
            <span className="row muted" style={{ fontSize: 12, gap: 6 }}>
              鏡写し
              <Toggle
                on={settings?.mirror ?? true}
                onChange={(v) => {
                  if (live.face) live.face.mirror = v
                  saveSetting({ mirror: v })
                }}
              />
            </span>
          </div>
          <Slider
            name="感度"
            value={sens}
            min={0.4}
            max={2}
            onChange={(v) => {
              setSens(v)
              if (live.face) live.face.sensitivity = v
            }}
          />
        </div>
      </div>
      <div className="section">
        <h3>
          <span className="ht">
            <Icon name="mic" size={14} /> マイクで口パク
          </span>
          <Toggle on={micOn} onChange={(v) => setMic(v)} />
        </h3>
        <div className="stack">
          <div className="meter">
            <b style={{ width: `${level * 100}%`, background: level > gate ? 'var(--ok)' : 'var(--fg-3)' }} />
            <i style={{ left: `${gate * 100}%` }} />
          </div>
          <Slider
            name="反応しはじめる音量"
            value={gate}
            min={0}
            max={0.6}
            onChange={(v) => {
              setGate(v)
              live.voice.gate = v
            }}
          />
          <select className="select" value={settings?.micId ?? ''} onChange={(e) => saveSetting({ micId: e.target.value })}>
            <option value="">既定のマイク</option>
            {devices
              .filter((d) => d.kind === 'audioinput')
              .map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label || 'マイク'}
                </option>
              ))}
          </select>
          <div className="row between">
            <span style={{ fontSize: 12 }}>カメラ使用中も声で口を動かす</span>
            <Toggle
              on={micMouth}
              onChange={(v) => {
                setMicMouth(v)
                live.micMouth = v
              }}
            />
          </div>
          <div className="row between">
            <span style={{ fontSize: 12 }} title="声の母音を聞き分けて、い・えは横に、う・おはすぼめて、口の形を変えます">あいうえおで口の形を変える</span>
            <Toggle
              on={vowels}
              onChange={(v) => {
                setVowels(v)
                live.voice.vowelShapes = v
              }}
            />
          </div>
          {model && (
            <Slider
              name="声で跳ねる"
              value={model.rig.voiceHop}
              min={0}
              max={2}
              onChange={(v) =>
                useApp.getState().patchModel((m) => {
                  m.rig.voiceHop = v
                  return m
                })
              }
              fmt={(v) => (v === 0 ? 'オフ' : v.toFixed(2))}
            />
          )}
        </div>
      </div>
      <div className="section">
        <h3>
          <span className="ht">
            <Icon name="key" size={14} /> ショートカット
          </span>
        </h3>
        <table className="table">
          <tbody>
            {[
              ['ジャンプ', 'Space'],
              ['ぴょんぴょん（切替）', 'H'],
              ['うなずき', 'N'],
              ['首かしげ', 'T'],
              ['ふりふり', 'W'],
              ['表情 1〜9 / 戻す', '1-9 / 0'],
              ['顔に寄る / 全体', 'F'],
              ['元に戻す / やり直す', '⌘Z / ⇧⌘Z'],
              ['アシスタント', '⌘K']
            ].map(([a, b]) => (
              <tr key={a}>
                <td>{a}</td>
                <td>
                  <span className="kbd">{b}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted small" style={{ marginBottom: 0 }}>
          他のアプリ使用中も {useApp.getState().platform === 'darwin' ? '⌘' : 'Ctrl'}+Shift+キー で操作できます
        </p>
      </div>
    </>
  )
}

/* ------------------------------------------------------------------ pad */

export function MotionPad() {
  const { model, hopping, activeExpr, set } = useApp()
  if (!model) return null
  const fire = (m: MotionName) => {
    player.current?.trigger(m)
    if (m === 'hop') set({ hopping: !hopping })
  }
  const btn = (m: MotionName, label: string, key: string) => (
    <button className={`padbtn ${m === 'hop' && hopping ? 'on' : ''}`} onClick={() => fire(m)} title={`${label}（${key === '␣' ? 'Space' : key}）`}>
      <Icon name={m} size={18} />
      <span>{label}</span>
    </button>
  )
  return (
    <div className="pad glass">
      {btn('jump', 'ジャンプ', '␣')}
      {btn('hop', 'ぴょんぴょん', 'H')}
      {btn('nod', 'うなずき', 'N')}
      {btn('tilt', 'かしげ', 'T')}
      {btn('wiggle', 'ふりふり', 'W')}
      {btn('surprise', 'びくっ', 'B')}
      {model.expressions.length > 0 && <div className="sep" />}
      {model.expressions.slice(0, 6).map((e, i) => (
        <button
          key={e.name}
          className={`padbtn ${activeExpr === e.name ? 'on' : ''}`}
          onClick={() => setExpression(activeExpr === e.name ? null : e.name)}
          title={`${e.name}（${i + 1}）`}
        >
          <Icon name="smile" size={18} />
          <span>{e.name}</span>
        </button>
      ))}
    </div>
  )
}

export function setExpression(name: string | null) {
  player.current?.animator?.setExpression(name)
  useApp.getState().set({ activeExpr: name })
}
