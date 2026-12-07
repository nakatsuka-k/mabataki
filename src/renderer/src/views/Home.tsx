import { useState } from 'react'
import { importMbtk, openModel, refreshList } from '../modelio'
import { useApp } from '../store'
import { Icon, Logo, timeAgo, useDismiss } from '../ui'

export function TopBar({ children }: { children?: React.ReactNode }) {
  const { platform } = useApp()
  return <header className={`topbar drag ${platform === 'darwin' ? 'mac' : 'win'}`}>{children}</header>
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

  return (
    <div className="home">
      <TopBar>
        <div className="brand">
          <Logo />
          Mabataki
        </div>
        <div className="spacer" />
        <KeyChips />
        <button className="btn ghost icon nodrag" title="設定" onClick={() => set({ settingsOpen: true })}>
          <Icon name="gear" />
        </button>
      </TopBar>
      <div className="home-body">
        <section className="home-left">
          <h1 className="home-title">
            一枚絵が、
            <br />
            <em>まばたき</em>する。
          </h1>
          <p className="home-sub">
            立ち絵を1枚入れるだけで、髪・顔・目・口をAIが切り分けてリグを組みます。カメラに合わせて首をふり、しゃべれば口が動いて、ぴょんと跳ねる。そのまま配信に出せます。
          </p>
          <div
            className={`dropzone ${over ? 'over' : ''}`}
            onClick={pick}
            onDragOver={(e) => {
              e.preventDefault()
              setOver(true)
            }}
            onDragLeave={() => setOver(false)}
            onDrop={async (e) => {
              e.preventDefault()
              setOver(false)
              const f = e.dataTransfer.files[0]
              if (!f) return
              const r = await readFile(f)
              startFromBytes(r.name, new Uint8Array(await r.blob.arrayBuffer()))
            }}
          >
            <div className="marks">
              <i />
              <i />
              <i />
              <i />
            </div>
            <div className="dz-inner">
              <Icon name="image" size={28} stroke={1.4} />
              <strong>立ち絵をここにドロップ</strong>
              <span>PNG / JPG / WebP　・　正面向き・顔がはっきり見える絵がおすすめ</span>
            </div>
          </div>
          <div className="steps-inline">
            <span>
              <b>01</b>背景を抜く
            </span>
            <span>
              <b>02</b>パーツに分ける
            </span>
            <span>
              <b>03</b>リグを組む
            </span>
            <span>
              <b>04</b>配信に出す
            </span>
          </div>
        </section>
        <section className="home-right">
          <header>
            <h2>つくったモデル</h2>
            <button className="btn ghost nodrag" onClick={sample}>
              サンプルを開く
            </button>
          </header>
          <div className="model-list">
            {models.length === 0 && (
              <div className="empty">
                まだモデルがありません。
                <br />
                左に立ち絵をドロップするか、「サンプルを開く」でキー無しのまま動きを試せます。
              </div>
            )}
            {models.map((m) => (
              <div key={m.id} className="model-row" style={{ position: 'relative' }} onClick={() => openModel(m.id)}>
                <div className="thumb" style={{ backgroundImage: m.thumbnail ? `url("${m.thumbnail}")` : undefined }} />
                <div>
                  <div className="name">{m.name}</div>
                  <div className="meta">
                    {m.layers} レイヤー · {timeAgo(m.updatedAt)}
                  </div>
                </div>
                <button
                  className="btn ghost icon more"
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
        </section>
      </div>
    </div>
  )
}
