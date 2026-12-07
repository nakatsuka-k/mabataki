import { getKey, loadSettings, type Provider } from './store'
export { partPrompt, type KeyColour } from './prompts'

const KEEP = 'Change NOTHING else: identical pose, framing, crop, hair, clothes, colours, lineart, background and image size.'

export const IMAGE_PROMPTS: Record<string, string> = {
  partmap:
    'Turn this exact image into a flat colour-coded segmentation map for 2D rigging. Every shape must stay exactly where it is (same pose, framing and size). ' +
    'Fill each region with ONE flat solid colour, no shading, no gradients, no outlines: background = solid mid grey #808080; ' +
    'all hair (bangs, side locks, back hair) = magenta #FF00FF; face skin and ears = green #00FF00; neck skin = blue #0000FF; ' +
    'eye whites and irises = cyan #00FFFF; eyebrows = red #FF0000; mouth and lips = orange #FF8000; ' +
    'things worn on the head (ribbons, hairpins, hats, earrings, animal ears, horns) = purple #8000FF; ' +
    'clothing and body accessories = yellow #FFFF00; arms, hands and legs skin = white #FFFFFF.',
  // Face edits describe what moves and how far, never emotion words: emotion prompts come back exaggerated and
  // cartoon-like. Mouth rules (no teeth, never wider than the closed mouth, rounded upper lip, opens downward)
  // follow the face standards published with Keshin2D Unlimited (MIT), which match what reads well when animated.
  eyesClosed:
    'Edit this exact image: close both eyes. The upper eyelids come down to meet the lower lash line, leaving one soft curved lash line per eye ' +
    'at the height of the lower half of the open eye, with the same lash thickness, colour and eye width as now. ' +
    `Keep the eyebrows, mouth and everything else exactly the same. ${KEEP}`,
  // eye whites with nothing in them: the iris becomes its own layer that moves with the gaze
  eyesEmpty:
    'Edit this exact image: remove the irises and pupils from both eyes, so each eye opening is filled only with the white of the eye ' +
    '(with the same soft pale shadow under the upper eyelid as now). The eyelids, eyelashes, eye outline, eye shape and eye size stay ' +
    `exactly the same; the eyes stay open. Keep the eyebrows, mouth and everything else exactly the same. ${KEEP}`,
  mouthOpen:
    'Edit this exact image: open the mouth as when saying "ah". The mouth stays the same width as the closed mouth or narrower and keeps its position; ' +
    'the upper lip is a soft rounded arch, the jaw opens downward, the inside of the mouth is a light pink with a little tongue at the bottom. ' +
    `No teeth, no sharp mouth corners, no wide cartoon grin. Keep the eyes exactly as they are. ${KEEP}`,
  mouthHalf:
    'Edit this exact image: open the mouth slightly, about one third of a full "ah". Same width as the closed mouth, same position, ' +
    `rounded upper lip, light pink inside, no teeth. Keep the eyes exactly as they are. ${KEEP}`
}

export function expressionPrompt(expr: string) {
  return (
    `Edit this exact image: change ONLY these parts of the face: ${expr}. Keep the eye size, iris colour, lash style and the mouth position ` +
    'the same as now (natural changes in the same art style, not exaggerated or cartoon-like). Do not add shadows, dark rings or makeup ' +
    `around the eyes. No teeth. ${KEEP}`
  )
}

const ANALYSIS_PROMPT = `You are helping rig a 2D VTuber model from a single character illustration.
Look at the image and answer with ONLY a JSON object, no prose:
{
  "isCharacter": boolean,            // one character, face clearly visible
  "facing": "front" | "left" | "right",
  "name": string,                     // a short cute name suggestion in Japanese katakana or hiragana
  "hairColor": "#rrggbb",            // dominant hair colour
  "skinColor": "#rrggbb",
  "hairLength": "short" | "medium" | "long",
  "face": [ymin, xmin, ymax, xmax],   // face (forehead to chin) box, integers normalised 0-1000
  "eyeLeft": [ymin, xmin, ymax, xmax],  // the eye on the viewer's left
  "eyeRight": [ymin, xmin, ymax, xmax],
  "mouth": [ymin, xmin, ymax, xmax],
  "energy": number,                   // 0 calm .. 1 very lively, from the character's vibe
  "warning": string                   // empty, or a short Japanese note if the image is hard to rig
}`

async function postJson(url: string, body: unknown, headers: Record<string, string>) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
  const text = await res.text()
  if (!res.ok) {
    let msg = text.slice(0, 400)
    try {
      const j = JSON.parse(text)
      msg = j.error?.message ?? msg
    } catch {}
    throw new Error(`${res.status}: ${msg}`)
  }
  return JSON.parse(text)
}

function parseJsonLoose(s: string) {
  const m = s.match(/\{[\s\S]*\}/)
  if (!m) throw new Error('AIの返答にJSONが見つかりませんでした')
  return JSON.parse(m[0])
}

function need(p: Provider) {
  const k = getKey(p)
  const names = { anthropic: 'Claude (Anthropic)', gemini: 'Gemini (Google)', openai: 'OpenAI' }
  if (!k) throw new Error(`${names[p]} のAPIキーが設定されていません。設定 → AIキー から入力してください。`)
  return k
}

async function claude(system: string, content: unknown[], maxTokens = 1200) {
  const s = loadSettings()
  const key = need('anthropic')
  const j = await postJson(
    'https://api.anthropic.com/v1/messages',
    { model: s.models.anthropic, max_tokens: maxTokens, system, messages: [{ role: 'user', content }] },
    { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
  )
  return (j.content ?? []).map((c: { text?: string }) => c.text ?? '').join('')
}

async function geminiText(prompt: string, imageB64?: string, mime = 'image/png') {
  const s = loadSettings()
  const key = need('gemini')
  const parts: unknown[] = []
  if (imageB64) parts.push({ inlineData: { mimeType: mime, data: imageB64 } })
  parts.push({ text: prompt })
  const j = await postJson(
    `https://generativelanguage.googleapis.com/v1beta/models/${s.models.geminiText}:generateContent`,
    { contents: [{ parts }], generationConfig: { responseMimeType: 'application/json' } },
    { 'x-goog-api-key': key }
  )
  return j.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text ?? '').join('') ?? ''
}

export async function analyze(imageB64: string, mime: string) {
  const s = loadSettings()
  if (s.analysisProvider === 'anthropic' && getKey('anthropic')) {
    const text = await claude('Return only JSON.', [
      { type: 'image', source: { type: 'base64', media_type: mime, data: imageB64 } },
      { type: 'text', text: ANALYSIS_PROMPT }
    ])
    return parseJsonLoose(text)
  }
  if (getKey('gemini')) return parseJsonLoose(await geminiText(ANALYSIS_PROMPT, imageB64, mime))
  if (getKey('anthropic')) {
    const text = await claude('Return only JSON.', [
      { type: 'image', source: { type: 'base64', media_type: mime, data: imageB64 } },
      { type: 'text', text: ANALYSIS_PROMPT }
    ])
    return parseJsonLoose(text)
  }
  throw new Error('解析用のAIキー（Claude または Gemini）が設定されていません。')
}

/** Image edit. Returns base64 PNG/JPEG data and its mime type. */
export async function editImage(
  imageB64: string,
  mime: string,
  prompt: string,
  aspectRatio?: string,
  extra: string[] = []
): Promise<{ data: string; mime: string }> {
  const s = loadSettings()
  const provider = s.imageProvider === 'openai' && getKey('openai') ? 'openai' : getKey('gemini') ? 'gemini' : getKey('openai') ? 'openai' : null
  if (!provider) throw new Error('画像生成用のAIキー（Gemini または OpenAI）が設定されていません。')
  if (provider === 'gemini') {
    const key = need('gemini')
    const j = await postJson(
      `https://generativelanguage.googleapis.com/v1beta/models/${s.models.geminiImage}:generateContent`,
      {
        contents: [
          {
            parts: [
              { inlineData: { mimeType: mime, data: imageB64 } },
              ...extra.map((data) => ({ inlineData: { mimeType: 'image/png', data } })),
              { text: prompt }
            ]
          }
        ],
        generationConfig: { responseModalities: ['IMAGE'], ...(aspectRatio ? { imageConfig: { aspectRatio } } : {}) }
      },
      { 'x-goog-api-key': key }
    )
    const part = j.candidates?.[0]?.content?.parts?.find((p: { inlineData?: unknown }) => p.inlineData)
    if (!part) {
      const reason = j.candidates?.[0]?.finishReason ?? j.promptFeedback?.blockReason ?? 'unknown'
      throw new Error(`画像が返ってきませんでした（${reason}）。別の絵で試すか、少し時間をおいてください。`)
    }
    return { data: part.inlineData.data, mime: part.inlineData.mimeType ?? 'image/png' }
  }
  const key = need('openai')
  const form = new FormData()
  form.append('model', s.models.openaiImage)
  form.append('prompt', prompt)
  form.append('image[]', new Blob([Buffer.from(imageB64, 'base64')], { type: mime }), 'input.png')
  extra.forEach((data, i) => form.append('image[]', new Blob([Buffer.from(data, 'base64')], { type: 'image/png' }), `input${i + 2}.png`))
  const res = await fetch('https://api.openai.com/v1/images/edits', { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: form })
  const j = await res.json()
  if (!res.ok) throw new Error(`${res.status}: ${j.error?.message ?? 'OpenAI error'}`)
  return { data: j.data[0].b64_json, mime: 'image/png' }
}

const ASSIST_PROMPT = `You tune a 2D VTuber rig for a Japanese streaming app. The user writes a request in natural language.
Reply with ONLY JSON:
{
  "reply": string,          // one short friendly Japanese sentence describing what you changed
  "rig": object,            // partial RigConfig to merge (only keys you change)
  "layers": [ { "id": string, "depth"?: number, "physics"?: { "stiffness"?: number, "damping"?: number, "amount"?: number } } ],
  "motion": string | null   // optionally one of: jump, hop, nod, shake, tilt, wiggle, surprise to preview
}
Ranges: head.yaw/pitch/parallax 0..2, head.roll degrees 0..30, body.sway 0..2, body.follow 0..1, breath.amount 0..2, breath.speed 0.3..2,
hair.stiffness/damping 0..1, hair.amount 0..2, hair.wind 0..1, bounce.height 0..2, bounce.squash 0..2, idle.motion 0..2, idle.blinkMin/blinkMax seconds, voiceHop 0..2.
Layer physics stiffness/damping 0..1, amount 0..2. Keep changes minimal and safe.`

export async function assist(request: string, rigJson: string, layersJson: string) {
  const s = loadSettings()
  const user = `Current rig:\n${rigJson}\n\nLayers:\n${layersJson}\n\nRequest: ${request}`
  if ((s.analysisProvider === 'anthropic' || !getKey('gemini')) && getKey('anthropic')) {
    return parseJsonLoose(await claude(ASSIST_PROMPT, [{ type: 'text', text: user }], 800))
  }
  if (getKey('gemini')) return parseJsonLoose(await geminiText(`${ASSIST_PROMPT}\n\n${user}`))
  throw new Error('アシスタントには Claude か Gemini のキーが必要です。')
}

export async function testKey(p: Provider): Promise<{ ok: boolean; message: string }> {
  try {
    const key = need(p)
    const s = loadSettings()
    if (p === 'anthropic') {
      await postJson(
        'https://api.anthropic.com/v1/messages',
        { model: s.models.anthropic, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] },
        { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
      )
    } else if (p === 'gemini') {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${s.models.geminiImage}`, { headers: { 'x-goog-api-key': key } })
      if (!res.ok) throw new Error(`${res.status}: ${(await res.text()).slice(0, 200)}`)
    } else {
      const res = await fetch('https://api.openai.com/v1/models', { headers: { authorization: `Bearer ${key}` } })
      if (!res.ok) throw new Error(`${res.status}`)
    }
    return { ok: true, message: '接続できました' }
  } catch (e) {
    return { ok: false, message: (e as Error).message }
  }
}
