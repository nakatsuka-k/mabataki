import { useEffect, useMemo, useRef, useState } from 'react'
import { createModel, openModel } from '../modelio'
import { runPipeline, type StepId, type StepState } from '../pipeline/run'
import { useApp } from '../store'
import { Icon, Logo, Toggle } from '../ui'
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
// Describe what moves on the face, not the emotion (emotion words come back exaggerated).
const EXPR_PROMPT: Record<string, string> = {
  にっこり: 'both eyes close into smiling arcs: each eye becomes one upward-curved lash line (an upside-down U), as thick and as wide as the upper lash line now; the mouth corners lift into a soft closed-mouth smile; light pink blush on the cheeks',
  びっくり: 'the eyes open a little wider showing more white around the irises, the eyebrows rise, the mouth opens into a small round "o" no wider than the closed mouth',
  てれ: 'a band of pink blush across both cheeks and the nose with a few short diagonal blush lines, the upper eyelids lower a little and the irises look slightly down to the side, the mouth is a small slightly wavy closed line',
  むっ: 'the inner ends of the eyebrows lower and move together, the upper eyelids lower slightly, the cheeks puff out a little, the mouth is a small short line pressed shut',
  かなしい: 'the inner ends of the eyebrows rise, the upper eyelids droop slightly, the eyes get a thin wet shine along the lower lid, the mouth corners turn slightly down',
  ウインク: 'the left eye (on the viewer side) closes into one curved lash line, the right eye stays open, the mouth corners lift into a soft closed-mouth smile'
}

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

  const hasAnalysisKey = !!keys?.anthropic.set || !!keys?.gemini.set
  const hasImageKey = !!keys?.gemini.set || !!keys?.openai.set
  const imageCalls = useImageAI ? 4 + (parts ? 5 : 0) + (mouthHalf ? 1 : 0) + exprs.length : 0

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
      // expression display names: use the chip labels the user picked
      res.model.expressions = res.model.expressions.map((e, i) => ({ ...e, name: exprs[i] ?? e.name }))
      res.model.layers = res.model.layers.map((l) => {
        if (l.role !== 'expression') return l
        const idx = Object.values(EXPR_PROMPT).indexOf(l.expression ?? '')
        const label = idx >= 0 ? Object.keys(EXPR_PROMPT)[idx] : l.expression
        return { ...l, expression: label, name: `表情：${label}` }
      })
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
                  <span className="t">AIで絵を読む</span>
                  <span className="d">顔の位置・髪の長さ・キャラの雰囲気を読み取ってリグの初期値に使います。Claude（推奨）か Gemini のキー。</span>
                  <Toggle on={useAnalysis && hasAnalysisKey} onChange={(v) => (hasAnalysisKey ? setUseAnalysis(v) : set({ settingsOpen: 'keys' }))} />
                </div>
                <div className="opt">
                  <span className="t">AIでパーツと差分を描く</span>
                  <span className="d">色分けマップ・目閉じ・口開きを描かせ、元絵との差分からレイヤーを正確に切り出します。Gemini か OpenAI のキー。</span>
                  <Toggle on={useImageAI && hasImageKey} onChange={(v) => (hasImageKey ? setUseImageAI(v) : set({ settingsOpen: 'keys' }))} />
                </div>
                {useImageAI && hasImageKey && (
                  <>
                    <div className="opt">
                      <span className="t">髪と体をパーツとして描き直す（推奨）</span>
                      <span className="d">
                        髪なしの顔・前髪・後ろ髪・首から下を、AIに1枚ずつ描かせます。元の絵を切り抜かないので、髪のフチがギザギザにならず、隠れていた所もきれいに描かれます。オフにすると元の絵から切り分けます（元の絵に忠実ですが、境目が粗くなります）。
                      </span>
                      <Toggle on={parts} onChange={setParts} />
                    </div>
                    <div className="opt">
                      <span className="t">口の半開きも作る</span>
                      <span className="d">口パクが3段階になり、しゃべりが自然になります。</span>
                      <Toggle on={mouthHalf} onChange={setMouthHalf} />
                    </div>
                    <div className="field">
                      <label>表情（あとからも追加できます）</label>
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
                  <div className="note warn">
                    画像AIのキーが無いので、色と形から自動で分けます（精度は下がります）。
                    <br />
                    <a style={{ color: 'inherit', textDecoration: 'underline', cursor: 'pointer' }} onClick={() => set({ settingsOpen: 'keys' })}>
                      Gemini キーを設定する
                    </a>
                  </div>
                )}
                <div className="note">
                  画像AIを {imageCalls} 回、解析AIを {useAnalysis && hasAnalysisKey ? 1 : 0} 回呼びます。目安：Gemini 3.1 Flash Image で1回あたり数円。料金は各社のアカウントに請求されます。
                </div>
              </>
            ) : (
              <>
                <h1>{failed ? 'うまくいきませんでした' : running ? 'つくっています' : 'できました'}</h1>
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
              <button className="btn primary lg" onClick={start}>
                {failed ? 'もう一度' : 'モデルをつくる'}
              </button>
            )}
            {running && <span className="muted" style={{ fontSize: 12 }}>{parts ? '1〜2分' : '30秒〜1分'}ほどかかります。差分は届いた順に左下へ並びます。</span>}
          </footer>
        </aside>
      </div>
    </div>
  )
}
