import { useEffect, useMemo, useRef, useState } from 'react'
import { createModel, openModel } from '../modelio'
import { EXPR_PROMPT } from '../pipeline/expressions'
import { runPipeline, type StepId, type StepState } from '../pipeline/run'
import { useApp } from '../store'
import { Hint, Icon, Logo, Toggle } from '../ui'
import { KeyChips, TopBar } from './Home'

const STEP_LABEL: Record<StepId, string> = {
  prepare: '絵を整える',
  analyze: '絵を読む（Claude）',
  nohair: '髪をとった絵（パーツの土台）',
  hairParts: '前髪・後ろ髪・体を1枚ずつ描く',
  partmap: 'パーツの色分けマップ',
  eyesClosed: '目を閉じた差分',
  eyesEmpty: '瞳をとった目（視線用）',
  mouthOpen: '口を開けた差分',
  mouthHalf: '口の半開き差分',
  expressions: '表情差分',
  build: 'レイヤー分け・補完・リグ',
  save: '保存'
}

const EXPRESSIONS = ['にっこり', 'びっくり', 'てれ', 'むっ', 'かなしい', 'ウインク']
export default function Create() {
  const { createFile, keys, set, notify } = useApp()
  const [name, setName] = useState('')
  const [useAnalysis, setUseAnalysis] = useState(!!keys?.anthropic.set || !!keys?.gemini.set)
  const [useImageAI, setUseImageAI] = useState(!!keys?.gemini.set || !!keys?.openai.set)
  const [parts, setParts] = useState(true)
  const [mouthHalf, setMouthHalf] = useState(true)
  const [exprs, setExprs] = useState<string[]>(['にっこり', 'びっくり'])
  const [running, setRunning] = useState(false)
  const [steps, setSteps] = useState<Partial<Record<StepId, { state: StepState; detail?: string; t0?: number; t1?: number }>>>({})
  const [previews, setPreviews] = useState<{ kind: string; url: string }[]>([])
  const [failed, setFailed] = useState<string | null>(null)
  const [, tick] = useState(0)
  const srcUrl = useMemo(() => (createFile ? URL.createObjectURL(createFile.blob) : ''), [createFile])
  const started = useRef(false)

  useEffect(() => {
    if (!running) return
    const t = setInterval(() => tick((x) => x + 1), 200)
    return () => clearInterval(t)
  }, [running])

  // a picture with scenery behind the character can only be cut out with the image AI
  const [scene, setScene] = useState(false)
  useEffect(() => {
    if (!createFile) return
    let alive = true
    createImageBitmap(createFile.blob).then((bmp) => {
      const s = 160 / Math.max(bmp.width, bmp.height)
      const w = Math.max(8, Math.round(bmp.width * s))
      const h = Math.max(8, Math.round(bmp.height * s))
      const c = new OffscreenCanvas(w, h)
      const ctx = c.getContext('2d', { willReadFrequently: true })!
      ctx.drawImage(bmp, 0, 0, w, h)
      bmp.close()
      const d = ctx.getImageData(0, 0, w, h).data
      let transparent = 0
      for (let i = 3; i < d.length; i += 4) if (d[i] < 250) transparent++
      const ring: number[] = []
      for (let x = 0; x < w; x++) ring.push(x, (h - 1) * w + x)
      for (let y = 1; y < h - 1; y++) ring.push(y * w, y * w + w - 1)
      // scenery: the border changes a lot from pixel to pixel and is far from one colour
      let busy = 0
      for (let k = 0; k + 2 < ring.length; k += 2) {
        const a = ring[k] * 4
        const b = ring[k + 2] * 4
        if (Math.abs(d[a] - d[b]) + Math.abs(d[a + 1] - d[b + 1]) + Math.abs(d[a + 2] - d[b + 2]) > 30) busy++
      }
      if (alive) setScene(transparent < (w * h) / 50 && busy > ring.length / 2 / 6)
    })
    return () => {
      alive = false
    }
  }, [createFile])

  // the illustration goes to the AI services: only art the user drew or may use (illustrators ask for this)
  const [rightsOk, setRightsOk] = useState(!!useApp.getState().settings?.rightsOk)
  const hasAnalysisKey = !!keys?.anthropic.set || !!keys?.gemini.set
  const hasImageKey = !!keys?.gemini.set || !!keys?.openai.set
  const imageCalls = useImageAI ? 4 + (parts ? 13 : 0) + (mouthHalf ? 1 : 0) + exprs.length : 0

  const start = async () => {
    if (!createFile || started.current) return
    started.current = true
    setRunning(true)
    setFailed(null)
    try {
      const res = await runPipeline(
        createFile.blob,
        {
          name: name.trim(),
          useAnalysis: useAnalysis && hasAnalysisKey,
          useImageAI: useImageAI && hasImageKey,
          parts,
          mouthHalf,
          expressions: exprs.map((e) => EXPR_PROMPT[e] ?? e)
        },
        {
          step: (id, state, detail) =>
            setSteps((s) => ({
              ...s,
              [id]: { state, detail, t0: state === 'running' ? (s[id]?.t0 ?? performance.now()) : s[id]?.t0, t1: state !== 'running' ? performance.now() : undefined }
            })),
          preview: (kind, url) => kind !== 'original' && setPreviews((p) => [...p, { kind, url }])
        }
      )
      setSteps((s) => ({ ...s, save: { state: 'running', t0: performance.now() } }))
      const id = await createModel(res.model, res.files)
      setSteps((s) => ({ ...s, save: { state: 'done', t0: s.save?.t0, t1: performance.now() } }))
      if (res.notes.includes('partmap-missing')) notify('AIのパーツ生成なしで作りました。精度を上げるには Gemini キーを設定してください。')
      await openModel(id)
      useApp.getState().set({ mode: 'layers' })
    } catch (e) {
      setFailed((e as Error).message)
      started.current = false
    } finally {
      setRunning(false)
    }
  }

  const order: StepId[] = ['prepare', 'analyze', 'nohair', 'hairParts', 'partmap', 'eyesClosed', 'eyesEmpty', 'mouthOpen', 'mouthHalf', 'expressions', 'build', 'save']
  const PREVIEW_LABEL: Record<string, string> = { nohair: '髪なし', hairFront: '前髪', hairBack: '後ろ髪', body: '体', partmapOrig: '髪の範囲', partmap: '色分け', eyesClosed: '目閉じ', eyesEmpty: '瞳なし', mouthOpen: '口開き', mouthHalf: '半開き', expression: '表情' }

  return (
    <div className="create">
      <TopBar>
        <button className="btn ghost icon nodrag" onClick={() => !running && set({ view: 'home', createFile: null })} disabled={running} title="戻る">
          <Icon name="back" />
        </button>
        <div className="brand">
          <Logo />
          新しいモデル
        </div>
        <div className="spacer" />
        <KeyChips />
      </TopBar>
      <div className="create-body">
        <div className="create-stage">
          {srcUrl && <img className="main" src={srcUrl} alt="" />}
          {running && <div className="scanline" />}
          <div className="variants">
            {previews.map((p, i) => (
              <figure key={i}>
                <img src={p.url} alt="" />
                <figcaption>{PREVIEW_LABEL[p.kind] ?? p.kind}</figcaption>
              </figure>
            ))}
          </div>
        </div>
        <aside className="create-side">
          <div className="scroll">
            {!running && !Object.keys(steps).length ? (
              <>
                <div className="stack" style={{ gap: 6 }}>
                  <h1>どう作りますか</h1>
                  <span className="muted" style={{ fontSize: 12 }}>
                    {createFile?.name}
                  </span>
                </div>
                <div className="field">
                  <label>モデルの名前</label>
                  <input className="input" placeholder="空欄ならAIが提案します" value={name} onChange={(e) => setName(e.target.value)} />
                </div>
                <div className="opt">
                  <span className="t">
                    <Icon name="eye" size={15} /> AIで絵を読む <Hint text="顔の位置や髪の長さを読み取り、動きの初期値にします（Claude か Gemini）" />
                  </span>
                  <span className="d">顔と髪の位置を読み取る</span>
                  <Toggle on={useAnalysis && hasAnalysisKey} onChange={(v) => (hasAnalysisKey ? setUseAnalysis(v) : set({ settingsOpen: 'keys' }))} />
                </div>
                <div className="opt">
                  <span className="t">
                    <Icon name="palette" size={15} /> AIで差分を描く <Hint text="目閉じ・口開き・色分けを描かせて、元の絵との差からパーツを作ります（Gemini か OpenAI）" />
                  </span>
                  <span className="d">目閉じ・口開き・色分け</span>
                  <Toggle on={useImageAI && hasImageKey} onChange={(v) => (hasImageKey ? setUseImageAI(v) : set({ settingsOpen: 'keys' }))} />
                </div>
                {useImageAI && hasImageKey && (
                  <>
                    <div className="opt">
                      <span className="t">
                        <Icon name="layersStack" size={15} /> パーツを描き直す <Hint text="髪なしの顔・前髪・後ろ髪・体・頭の飾りを1枚ずつ描かせます。縁がギザギザにならず、あとから1枚ずつ描き直せます。オフにすると元の絵から切り抜きます" />
                      </span>
                      <span className="d">推奨・縁がきれい</span>
                      <Toggle on={parts} onChange={setParts} />
                    </div>
                    <div className="opt">
                      <span className="t">
                        <Icon name="mic" size={15} /> 口の半開き
                      </span>
                      <span className="d">口パクが3段階に</span>
                      <Toggle on={mouthHalf} onChange={setMouthHalf} />
                    </div>
                    <div className="field">
                      <label>
                        <Icon name="smile" size={14} /> 表情
                      </label>
                      <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                        {EXPRESSIONS.map((e) => (
                          <span key={e} className={`chip ${exprs.includes(e) ? 'on' : ''}`} onClick={() => setExprs((x) => (x.includes(e) ? x.filter((y) => y !== e) : [...x, e]))}>
                            {e}
                          </span>
                        ))}
                      </div>
                    </div>
                  </>
                )}
                {!hasImageKey && (
                  <div className={`note warn ${scene ? 'strong' : ''}`}>
                    <b>
                      <Icon name="info" size={14} /> {scene ? '背景のある絵です' : '画像AIのキーがありません'}
                    </b>
                    <span>{scene ? 'キー無しでは人物を切り抜けず、背景ごと1枚で動きます。' : '色と形だけで分けるので、髪の縁が粗くなります。'}</span>
                    <button className="btn primary" onClick={() => set({ settingsOpen: 'keys' })}>
                      <Icon name="key" size={14} /> Gemini キーを設定
                    </button>
                  </div>
                )}
                {(useAnalysis && hasAnalysisKey) || (useImageAI && hasImageKey) ? (
                  <label className="rights">
                    <input
                      type="checkbox"
                      checked={rightsOk}
                      onChange={(e) => {
                        setRightsOk(e.target.checked)
                        window.mb.settings.set({ rightsOk: e.target.checked })
                      }}
                    />
                    <span>
                      自分の絵か、使う許可をもらった絵です
                      <Hint text="AIを使う時、絵は選んだAIサービス（Anthropic・Google・OpenAI）に送られます。人の絵は、描いた人の許可なく使わないでください" />
                    </span>
                  </label>
                ) : null}
                <div className="note cost">
                  {imageCalls + (useAnalysis && hasAnalysisKey ? 1 : 0) ? (
                    <>
                      AI {imageCalls + (useAnalysis && hasAnalysisKey ? 1 : 0)} 回・1回数円
                      <Hint text="料金は各AIサービスのアカウントに請求されます（Gemini 3.1 Flash Image で1回あたり数円）" />
                    </>
                  ) : (
                    'AIは使いません・無料'
                  )}
                </div>
              </>
            ) : (
              <>
                <h1>{failed ? 'うまくいきませんでした' : running ? 'つくっています' : 'できました'}</h1>
                {(() => {
                  const all = order.filter((id) => steps[id] && steps[id]!.state !== 'skipped')
                  const done = all.filter((id) => steps[id]!.state === 'done').length
                  const t0 = Math.min(...Object.values(steps).map((x) => x?.t0 ?? Infinity))
                  const sec = Number.isFinite(t0) ? Math.round((performance.now() - t0) / 1000) : 0
                  return running ? (
                    <div className="runbar">
                      <div className="track">
                        <b style={{ width: `${Math.round(((done + 0.5) / Math.max(1, all.length)) * 100)}%` }} />
                      </div>
                      <span className="mono">{sec}s</span>
                    </div>
                  ) : null
                })()}
                <div className="steplist">
                  {order.map((id) => {
                    const st = steps[id]
                    if (!st) return null
                    const tm = st.t0 ? (((st.t1 ?? performance.now()) - st.t0) / 1000).toFixed(1) + 's' : ''
                    return (
                      <div key={id} className={`step ${st.state}`}>
                        <span className="ic" />
                        <div>
                          <div className="t">{STEP_LABEL[id]}</div>
                          {st.detail && <div className="d">{st.detail}</div>}
                        </div>
                        <span className="tm">{st.state === 'skipped' ? '—' : tm}</span>
                      </div>
                    )
                  })}
                </div>
                {failed && <div className="note warn">{failed}</div>}
              </>
            )}
          </div>
          <footer>
            {!running && (
              <button
                className={`btn lg ${!hasImageKey && scene && !failed ? '' : 'primary'}`}
                disabled={!rightsOk && ((useAnalysis && hasAnalysisKey) || (useImageAI && hasImageKey))}
                onClick={start}
              >
                <Icon name={failed ? 'refresh' : 'spark'} size={16} /> {failed ? 'もう一度' : !hasImageKey && scene ? 'このまま作る（背景ごと）' : 'モデルをつくる'}
              </button>
            )}
            {running && <span className="muted" style={{ fontSize: 12 }}>{parts ? '1〜2分' : '30秒〜1分'}ほどかかります</span>}
          </footer>
        </aside>
      </div>
    </div>
  )
}
