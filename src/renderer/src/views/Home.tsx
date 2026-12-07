import { useEffect, useState } from 'react'
import sampleArt from '../assets/sample.webp'
import { importMbtk, openModel, refreshList } from '../modelio'
import { useApp } from '../store'
import { Icon, Logo, timeAgo, useDismiss } from '../ui'
import { getLang, onLang, setLang, type Lang } from '../i18n'

export function TopBar({ children }: { children?: React.ReactNode }) {
  const { platform } = useApp()
  return <header className={`topbar drag ${platform === 'darwin' ? 'mac' : 'win'}`}>{children}</header>
}

/** 日本語 ⇄ English, right in the top bar. */
export function LangButton() {
  const [l, setL] = useState(getLang())
  useEffect(() => onLang(setL) as () => void, [])
  return (
    <button
      className="btn ghost nodrag langbtn"
      data-notr
      title={l === 'ja' ? 'English' : '日本語'}
      onClick={async () => {
        const next: Lang = l === 'ja' ? 'en' : 'ja'
        setLang(next)
        const r = await window.mb.settings.set({ lang: next })
        if (r.settings) useApp.getState().set({ settings: r.settings })
      }}
    >
      <Icon name="globe" size={14} /> {l === 'ja' ? 'EN' : 'JA'}
    </button>
  )
}

export function KeyChips() {
  const { keys, set } = useApp()
  if (!keys) return null
  const item = (label: string, ok: boolean) => (
    <span className="chip nodrag" onClick={() => set({ settingsOpen: 'keys' })} title="AIキーの設定">
      <span className={`dot ${ok ? 'ok' : ''}`} />
      {label}
    </span>
  )
  return (
    <div className="row nodrag">
      {item('Claude', keys.anthropic.set)}
      {item(keys.openai.set && !keys.gemini.set ? 'OpenAI' : 'Gemini', keys.gemini.set || keys.openai.set)}
    </div>
  )
}

async function readFile(f: File) {
  return { blob: f as Blob, name: f.name }
}

export async function startFromBytes(name: string, bytes: Uint8Array) {
  const s = useApp.getState()
  if (name.toLowerCase().endsWith('.mbtk')) {
    try {
      const id = await importMbtk(bytes)
      await openModel(id)
    } catch (e) {
      s.notify((e as Error).message, true)
    }
    return
  }
  const type = name.toLowerCase().endsWith('.png') ? 'image/png' : name.toLowerCase().endsWith('.webp') ? 'image/webp' : 'image/jpeg'
  s.set({ createFile: { blob: new Blob([bytes as BlobPart], { type }), name }, view: 'create' })
}

// scripted visual checks (MABATAKI_SHOT "file:" step) open an illustration through here
;(window as unknown as { __mabataki: object }).__mabataki = {
  ...(window as unknown as { __mabataki: object }).__mabataki,
  open: (name: string, b64: string) => startFromBytes(name, Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)))
}

function RowMenu({ id, onClose }: { id: string; onClose: () => void }) {
  const ref = useDismiss(true, onClose)
  const { notify } = useApp()
  return (
    <div className="menu" ref={ref} style={{ right: 8, top: 40 }}>
      <button
        className="danger"
        onClick={async (e) => {
          e.stopPropagation()
          if (!confirm('このモデルを削除しますか？元に戻せません。')) return
          await window.mb.models.remove(id)
          await refreshList()
          notify('削除しました')
          onClose()
        }}
      >
        削除 <Icon name="trash" size={14} />
      </button>
    </div>
  )
}

export default function Home() {
  const { models, set, notify } = useApp()
  const [over, setOver] = useState(false)
  const [menu, setMenu] = useState<string | null>(null)

  const pick = async () => {
    const r = await window.mb.dialog.openImage()
    if (r) startFromBytes(r.name, new Uint8Array(r.bytes))
  }

  const sample = async () => {
    try {
      const bytes = await window.mb.sample()
      const id = await importMbtk(new Uint8Array(bytes))
      await openModel(id)
    } catch (e) {
      notify('サンプルを開けませんでした：' + (e as Error).message, true)
    }
  }

  // an illustration can also be pasted (⌘V / Ctrl+V) or dropped anywhere on the window
  useEffect(() => {
    const onPaste = async (e: ClipboardEvent) => {
      const f = [...(e.clipboardData?.files ?? [])].find((x) => x.type.startsWith('image/'))
      if (!f) return
      e.preventDefault()
      startFromBytes(f.name || 'pasted.png', new Uint8Array(await f.arrayBuffer()))
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [])
  const drop = {
    onDragOver: (e: React.DragEvent) => {
      e.preventDefault()
      setOver(true)
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(false)
    },
    onDrop: async (e: React.DragEvent) => {
      e.preventDefault()
      setOver(false)
      const f = e.dataTransfer.files[0]
      if (!f) return
      const r = await readFile(f)
      startFromBytes(r.name, new Uint8Array(await r.blob.arrayBuffer()))
    }
  }

  return (
    <div className="home" {...drop}>
      <TopBar>
        <div className="brand">
          <Logo />
          Mabataki
        </div>
        <div className="spacer" />
        <KeyChips />
        <LangButton />
        <button className="btn ghost icon nodrag" title="設定" onClick={() => set({ settingsOpen: true })}>
          <Icon name="gear" />
        </button>
      </TopBar>
      <div className="home-body">
        <section className="home-left">
          <h1 className="home-title">
            一枚絵が、
            <br />
            まばたきする。
          </h1>
          <p className="home-sub">
            立ち絵1枚から、配信で動くモデルを。
          </p>
          <div className={`dropzone ${over ? 'over' : ''}`} onClick={pick}>
            <div className="marks">
              <i />
              <i />
              <i />
              <i />
            </div>
            <div className="dz-inner">
              <Icon name="image" size={28} stroke={1.4} />
              <strong>立ち絵をドロップ</strong>
              <span>またはクリックして選ぶ（PNG・JPG・WebP）</span>
              <span className="dz-keys">
                <span className="kbd">{navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl'}</span>
                <span className="kbd">V</span> で貼り付けも
              </span>
            </div>
          </div>
          <div className="steps-inline">
            <span>
              <Icon name="eye" size={14} />絵を読む
            </span>
            <span>
              <Icon name="layersStack" size={14} />パーツを描く
            </span>
            <span>
              <Icon name="motion" size={14} />動きをつける
            </span>
            <span>
              <Icon name="live" size={14} />配信に出す
            </span>
          </div>
        </section>
        <section className="home-right">
          <header>
            <h2>
              つくったモデル{models.length > 0 && <span className="count mono">{models.length}</span>}
            </h2>
            {models.length > 0 && (
              <button className="btn ghost nodrag" onClick={sample}>
                <Icon name="play" size={13} /> サンプル
              </button>
            )}
          </header>
          <div className="model-list">
            {models.length === 0 && (
              <div className="sample-card" onClick={sample}>
                <div className="art">
                  <img src={sampleArt} alt="" draggable={false} />
                </div>
                <div className="body">
                  <b>まずはサンプルで</b>
                  <span>キーが無くても、すぐ動かせます</span>
                  <button className="btn primary nodrag">
                    <Icon name="play" size={14} /> サンプルを開く
                  </button>
                </div>
              </div>
            )}
            {models.length === 0 && (
              <div className="features">
                {(
                  [
                    ['camera', 'カメラで動く', '顔の向き・まばたき・口'],
                    ['mic', 'マイクで口パク', '母音で口の形も'],
                    ['live', 'OBS にそのまま', '背景透過のURL'],
                    ['layersStack', 'PSD 書き出し', 'Live2D の下ごしらえに']
                  ] as const
                ).map(([icon, t, d]) => (
                  <div key={t} className="feature">
                    <Icon name={icon} size={18} />
                    <b>{t}</b>
                    <span>{d}</span>
                  </div>
                ))}
              </div>
            )}
            <div className="model-grid">
              {models.map((m) => (
                <div key={m.id} className="model-card" onClick={() => openModel(m.id)}>
                  <div className="thumb" style={{ backgroundImage: m.thumbnail ? `url("${m.thumbnail}")` : undefined }} />
                  <div className="info">
                    <div className="name" title={m.name}>
                      {m.name}
                    </div>
                    <div className="meta">
                      {m.layers} レイヤー · {timeAgo(m.updatedAt)}
                    </div>
                  </div>
                  <button
                    className="btn ghost icon more"
                    title="その他"
                    onClick={(e) => {
                      e.stopPropagation()
                      setMenu(m.id)
                    }}
                  >
                    <Icon name="more" />
                  </button>
                  {menu === m.id && <RowMenu id={m.id} onClose={() => setMenu(null)} />}
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>
    </div>
  )
}
