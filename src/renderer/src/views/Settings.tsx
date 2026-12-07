import { useState } from 'react'
import { useApp } from '../store'
import { Hint, Icon, Seg, Toggle } from '../ui'
import { getLang, setLang, type Lang } from '../i18n'

type Tab = 'keys' | 'models' | 'output' | 'about'

const PROVIDERS = [
  {
    id: 'anthropic' as const,
    name: 'Claude（Anthropic）',
    role: '絵の読み取り・言葉での調整アシスタント',
    url: 'https://console.anthropic.com/settings/keys',
    placeholder: 'sk-ant-…'
  },
  {
    id: 'gemini' as const,
    name: 'Gemini（Google）',
    role: 'パーツの色分け・目閉じ/口開き/表情の差分を描く（推奨）',
    url: 'https://aistudio.google.com/apikey',
    placeholder: 'AIza…'
  },
  {
    id: 'openai' as const,
    name: 'OpenAI',
    role: '差分を描く（Gemini の代わり）',
    url: 'https://platform.openai.com/api-keys',
    placeholder: 'sk-…'
  }
]

function KeyCard({ p }: { p: (typeof PROVIDERS)[number] }) {
  const { keys, set } = useApp()
  const [val, setVal] = useState('')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const st = keys?.[p.id]
  const save = async () => {
    setBusy(true)
    const k = await window.mb.keys.set(p.id, val)
    set({ keys: k })
    setVal('')
    const r = await window.mb.keys.test(p.id)
    setMsg({ ok: r.ok, text: r.message })
    setBusy(false)
  }
  return (
    <div className="keycard">
      <header>
        <span className={`dot ${st?.set ? 'ok' : ''}`} />
        <b>{p.name}</b>
        <span className="spacer" />
        {st?.set && <span className="mono muted" style={{ fontSize: 11 }}>{st.hint}</span>}
      </header>
      <p>
        {p.role}　<a onClick={() => window.mb.openExternal(p.url)}>キーを発行 ↗</a>
      </p>
      <div className="row">
        <input
          className="input"
          type="password"
          placeholder={st?.set ? '新しいキーで上書き' : p.placeholder}
          value={val}
          onChange={(e) => setVal(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && val && save()}
        />
        <button className="btn primary" disabled={!val || busy} onClick={save}>
          保存
        </button>
        {st?.set && (
          <button
            className="btn"
            disabled={busy}
            onClick={async () => {
              setBusy(true)
              const r = await window.mb.keys.test(p.id)
              setMsg({ ok: r.ok, text: r.message })
              setBusy(false)
            }}
          >
            確認
          </button>
        )}
        {st?.set && (
          <button
            className="btn ghost icon"
            title="削除"
            onClick={async () => {
              set({ keys: await window.mb.keys.set(p.id, '') })
              setMsg(null)
            }}
          >
            <Icon name="trash" size={14} />
          </button>
        )}
      </div>
      {msg && (
        <p style={{ color: msg.ok ? 'var(--ok)' : 'var(--live)' }}>
          {msg.ok ? '✓ ' : ''}
          {msg.text}
        </p>
      )}
    </div>
  )
}

export default function SettingsModal() {
  const { settingsOpen, set, settings, version } = useApp()
  const [tab, setTab] = useState<Tab>(typeof settingsOpen === 'string' ? (settingsOpen as Tab) : 'keys')
  const close = () => set({ settingsOpen: false })
  const save = async (patch: object) => {
    const r = await window.mb.settings.set(patch)
    if (r.settings) set({ settings: r.settings })
    if (r.ok === false) useApp.getState().notify(r.error, true)
  }
  if (!settings) return null
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="modal">
        <nav>
          {(
            [
              ['keys', 'AIキー', 'key'],
              ['models', 'AIモデル', 'spark'],
              ['output', '配信・操作', 'live'],
              ['about', 'このアプリ', 'info']
            ] as [Tab, string, string][]
          ).map(([k, l, ic]) => (
            <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
              <Icon name={ic} size={15} /> {l}
            </button>
          ))}
        </nav>
        <div className="content">
          {tab === 'keys' && (
            <>
              <h2>AIキー</h2>
              <p className="muted small" style={{ margin: 0 }}>
                キーはこのPCに暗号化して保存し、各社へ直接送ります
                <Hint text="macOS キーチェーン / Windows DPAPI で保存します。料金は各社のアカウントに請求されます" />
              </p>
              {PROVIDERS.map((p) => (
                <KeyCard key={p.id} p={p} />
              ))}
            </>
          )}
          {tab === 'models' && (
            <>
              <h2>AIモデル</h2>
              <div className="field">
                <label>絵の読み取り・アシスタント</label>
                <Seg value={settings.analysisProvider} onChange={(v) => save({ analysisProvider: v })} options={[['anthropic', 'Claude'], ['gemini', 'Gemini']]} />
              </div>
              <div className="field">
                <label>差分を描く画像AI</label>
                <Seg value={settings.imageProvider} onChange={(v) => save({ imageProvider: v })} options={[['gemini', 'Gemini'], ['openai', 'OpenAI']]} />
              </div>
              <div className="field">
                <label>Claude モデル</label>
                <select className="select" value={settings.models.anthropic} onChange={(e) => save({ models: { anthropic: e.target.value } })}>
                  <option value="claude-haiku-5-5">Claude Haiku 5.5（速い・安い）</option>
                  <option value="claude-sonnet-5-5">Claude Sonnet 5.5（読み取りが正確）</option>
                </select>
              </div>
              <div className="field">
                <label>Gemini 画像モデル</label>
                <select className="select" value={settings.models.geminiImage} onChange={(e) => save({ models: { geminiImage: e.target.value } })}>
                  <option value="gemini-3.1-flash-image">Gemini 3.1 Flash Image（推奨）</option>
                  <option value="gemini-3.1-flash-lite-image">Gemini 3.1 Flash Lite Image（安い）</option>
                  <option value="gemini-3-pro-image">Gemini 3 Pro Image（高精度・高い）</option>
                </select>
              </div>
              <div className="field">
                <label>Gemini テキストモデル</label>
                <input className="input" value={settings.models.geminiText} onChange={(e) => save({ models: { geminiText: e.target.value } })} />
              </div>
              <div className="field">
                <label>OpenAI 画像モデル</label>
                <input className="input" value={settings.models.openaiImage} onChange={(e) => save({ models: { openaiImage: e.target.value } })} />
              </div>
            </>
          )}
          {tab === 'output' && (
            <>
              <h2>配信・操作</h2>
              <div className="field">
                <label>OBS 用ポート番号</label>
                <input
                  className="input mono"
                  style={{ width: 120 }}
                  defaultValue={settings.outputPort}
                  onBlur={(e) => {
                    const v = parseInt(e.target.value, 10)
                    if (v > 1024 && v < 65535 && v !== settings.outputPort) save({ outputPort: v })
                  }}
                />
              </div>
              <div className="row between">
                <div style={{ fontWeight: 600 }}>
                  <Icon name="globe" size={14} /> 言語 / Language
                </div>
                <Seg<string>
                  value={settings.lang || (getLang() === 'en' ? 'en' : 'ja')}
                  onChange={(v) => {
                    save({ lang: v })
                    setLang(v as Lang)
                  }}
                  options={[
                    ['ja', '日本語'],
                    ['en', 'English']
                  ]}
                />
              </div>
              <div className="row between">
                <div>
                  <div style={{ fontWeight: 600 }}>グローバルショートカット</div>
                  <div className="muted" style={{ fontSize: 11.5 }}>
                    他のアプリ使用中も {useApp.getState().platform === 'darwin' ? '⌘' : 'Ctrl'}+Shift+キー で操作
                  </div>
                </div>
                <Toggle on={settings.globalHotkeys} onChange={(v) => save({ globalHotkeys: v })} />
              </div>
              <div className="row between">
                <div>
                  <div style={{ fontWeight: 600 }}>カメラを鏡写しにする</div>
                  <div className="muted" style={{ fontSize: 11.5 }}>右を向くと画面でも右を向く</div>
                </div>
                <Toggle on={settings.mirror} onChange={(v) => save({ mirror: v })} />
              </div>
            </>
          )}
          {tab === 'about' && (
            <>
              <h2>Mabataki</h2>
              <p className="muted" style={{ margin: 0, lineHeight: 1.8 }}>
                バージョン <span className="mono">{version}</span>
                <br />
                一枚絵から、配信で動くモデルを。MIT ライセンス
              </p>
              <div className="row">
                <button className="btn" onClick={() => window.mb.openExternal('https://mabataki-bps.pages.dev')}>
                  公式サイト
                </button>
                <button className="btn" onClick={() => window.mb.openExternal('https://github.com/nakatsuka-k/mabataki')}>
                  GitHub
                </button>
                <button className="btn" onClick={() => window.mb.openExternal('https://github.com/nakatsuka-k/mabataki/releases')}>
                  最新版を確認
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
