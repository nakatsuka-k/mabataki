# Mabataki

**一枚絵が、まばたきする。** 立ち絵を1枚入れると、髪・顔・目・口をレイヤーに分けてリグを組み、
カメラとマイクで動く配信用モデルにするデスクトップアプリです（macOS / Windows）。

**ダウンロード: https://mabataki-bps.pages.dev** （[Releases](https://github.com/nakatsuka-k/mabataki/releases/latest) からも入手できます）

- 一枚絵 → 自動レイヤー分け（体・後ろ髪・顔・目・目閉じ・口・口開き・前髪・表情）
- 首振り・まばたき・口パク・髪の揺れ・ジャンプ（ぴょんぴょん）・うなずき・首かしげ
- Webカメラで顔トラッキング（MediaPipe、映像は端末の外に出ません）、マイクで口パク（声の母音「あいうえお」で口の形も変わります）
- OBS のブラウザソースにそのまま出せるローカル配信（背景透過）、デスクトップ透過ウィンドウ
- レイヤー分けPSD書き出し（Live2D / Photoshop で続きの作業ができます）

AIは自分のキーで使います（設定 → AIキー）。キーは OS の暗号化ストレージに保存され、
アプリから外へ送るのは各AIサービスへのリクエストだけです。

| 用途 | 対応 | 既定モデル |
| --- | --- | --- |
| 絵の解析（顔・目・口の位置、名前の提案） | Claude / Gemini | `claude-haiku-5-5` / `gemini-3.5-flash` |
| 差分画像（目閉じ・口開き・パーツ色分け・表情） | Gemini / OpenAI | `gemini-3.1-flash-image` / `gpt-image-2` |

キーが無くても「サンプルを開く」で動きを試せます。

## How the layer builder works

The image model is asked for pixel-aligned variants of the illustration (eyes closed, mouth open, a flat
colour-coded part map). Everything after that is plain TypeScript in a worker (`src/renderer/src/pipeline`):

1. **Align** each variant to the original by edge correlation (works across flat part maps and shaded art).
2. **Label** pixels from the part map, then re-decide a 2px band around every border with geodesic region
   growing on the original, so borders sit on the lineart and the occluding part owns the outline.
3. **Background**: a local backdrop model (plain colour or gradient) confirms the part map; scenery backdrops
   fall back to the part map, and grey the part map forgot inside the body (a V-neck) is recovered.
4. **Matte**: alpha in a narrow band from a shared-sampling style colour-line projection, rim colours from
   multi-level foreground estimation (Germer et al. 2020) — no paper halo on dark backgrounds.
5. **Hair** is split into strands along the lineart; side locks move with the bangs, the rest is back hair.
6. **Fills**: back hair continues behind the head, the body under the hair and chin, the face under the
   bangs; every lower layer reaches 2px under the layers above, so head turns never open seams.

`tools/layer-lab` runs the same code under Node and scores halo / rim / seams for regression checks.

## Develop

```sh
npm install          # also copies the MediaPipe runtime + face model into src/renderer/public
npm run dev          # electron-vite dev server
npm run typecheck
npm run dist:mac     # or dist:win
npm run site:dev     # landing page (site/), deployed to Cloudflare Pages
```

Releases: push a `v*` tag; GitHub Actions builds the macOS dmg/zip (arm64 + x64) and the Windows installer and
attaches them to the release. Builds are not code-signed yet, so macOS asks for right-click → Open on first launch.

Prior art we learned from: [Keshin2D Unlimited](https://github.com/sa2kiryo/Keshin2D-Unlimited) (vowel lip sync, face and motion quality rules),
[pymatting](https://github.com/pymatting/pymatting) (foreground estimation),
[See-through](https://github.com/shitagaki-lab/see-through) (anime layer decomposition),
[Inochi Creator](https://github.com/Inochi2D/inochi-creator) (auto meshing),
[anime-segmentation](https://github.com/SkyTNT/anime-segmentation).

MIT License — see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for ported code.
