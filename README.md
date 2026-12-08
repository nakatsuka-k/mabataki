# Mabataki

**一枚絵が、まばたきする。** 立ち絵を1枚入れると、髪・顔・目・口をレイヤーに分けてリグを組み、
カメラとマイクで動く配信用モデルにするデスクトップアプリです（macOS / Windows）。

**ダウンロード: https://mabataki-bps.pages.dev** （[Releases](https://github.com/nakatsuka-k/mabataki/releases/latest) からも入手できます）

- 一枚絵 → 自動レイヤー分け（体・後ろ髪・顔・目・瞳・口・前髪と横髪の房・頭の飾り・表情）。髪なしの顔・前髪・後ろ髪・体・頭の飾りはAIが1枚ずつ描くので、髪のフチがギザギザになりません。描いたパーツはモデルに保存され、合わないパーツだけあとから描き直せます
- 首振り・まばたき・視線（瞳が目の中で動く。カメラの目線・カーソルを追う）・口パク・房ごとの髪の揺れ・ジャンプ（ぴょんぴょん）・うなずき・首かしげ
- カメラが無くても動く：デスクトップのマウスカーソルを目で追う（目が先に動き、頭が少し遅れてついてくる）／「おまかせ」で見回し・表情・うなずき・口パクを自動で演じる
- Webカメラで顔トラッキング（MediaPipe、映像は端末の外に出ません）、マイクで口パク（声の母音「あいうえお」で口の形も変わります）
- OBS のブラウザソースにそのまま出せるローカル配信（背景透過）、デスクトップ透過ウィンドウ
- レイヤー分けPSD書き出し（Live2D / Photoshop で続きの作業ができます）
- 日本語 / English 切り替え（アプリ・サイトとも。地球アイコンから）
- 翼・しっぽは別レイヤー（翼は羽ばたき、しっぽは揺れる。どちらも固いまま回す）。動物マスコットなど髪のないキャラ、斜め向き・全身で頭が小さい絵、厚塗りにも対応
- SDキャラ（2〜3頭身）も自動で見分けて、腕の長さ・腰の位置・髪の長さの読み方を体の比率に合わせる。ジャンプは少し弾む初期値
- 書き出したPSDを Photoshop / CLIP STUDIO で手直しして読み込み直せる（同じ名前のレイヤーを差し替え）
- 全身の立ち絵に対応：体は上半身・下半身・上腕（左右）・前腕と手（左右）の固いパーツに分け、切り絵の人形のように回す・ずらすだけで動かす（メッシュを曲げない）。足は床につけたまま上半身が腰を軸に揺れ、腕は肩とひじから振り子のように遅れてついてくる。配信は「全身／上半身／顔」の映す範囲を選べる

AIは自分のキーで使います（設定 → AIキー）。キーは OS の暗号化ストレージに保存され、
アプリから外へ送るのは各AIサービスへのリクエストだけです。

| 用途 | 対応 | 既定モデル |
| --- | --- | --- |
| 絵の解析（顔・目・口の位置、名前の提案） | Claude / Gemini | `claude-haiku-5-5` / `gemini-3.5-flash` |
| パーツと差分（髪なし・前髪・後ろ髪・体・目閉じ・口開き・色分け・表情） | Gemini / OpenAI | `gemini-3.1-flash-image` / `gpt-image-2` |

キーが無くても「サンプルを開く」で動きを試せます。

## How the layer builder works

### Drawn parts (default)

Cutting hair out of a finished illustration always leaves a saw-tooth where the bangs meet the forehead, and
whatever the hair hid has to be guessed. So, as in Keshin2D Unlimited's `partsgen`, the image model draws the
parts one at a time on a flat green (or magenta) backdrop: the character with all hair removed, the front hair
alone, the back hair alone (one continuous surface behind the head) and the body from the neck down (neck
extended behind the chin). Part map, closed eyes, open mouth and expressions are drawn from the hairless image,
so every face piece shares one source. `src/renderer/src/pipeline/parts.ts` then:

1. **Keys** each part (alpha from key dominance, edge colours from foreground estimation, despill; key-coloured
   details inside the outline stay opaque).
   The front hair is asked for twice — drawn alone, and as an edit of the illustration (keep the front hair, paint the
   rest) — and the candidate that lies in the illustration's hair, covers the crown and keeps its colours (compared
   blurred, hue weighted) is used; faint ghost outlines of painted-over parts are dropped.
2. **Registers** it: a scale + offset fit against where the illustration's own part map has hair / a body
   (a part drawn "alone" often comes back zoomed in), then an edge-based shift.
3. **Clips** invented hair to the illustration's hair (dilated) and the neck extension to a neck-wide column.
4. **Matches colours** to the illustration: a median colour offset per brightness band, measured pixel by pixel
   where the part and the illustration show the same thing (image models add a cast: silver hair comes back teal,
   purple lineart comes back grey). Hair and body parts are also despilled all over when the illustration has no
   key colour there (a model draws thin gaps between strands as dark key-tinted lines no backdrop path reaches);
   key-coloured details the illustration has (green eyes, a button) keep a margin.
5. **Patches holes**: hair the illustration shows but no drawn part covers (twin tails drawn thinner, a lock moved)
   is taken from the illustration itself, matted, and placed under the drawn part (front hair over the face/body,
   back hair elsewhere).
6. **Head wear** (ribbons, clips, hats, animal ears) is its own part, asked as an edit of the illustration ("keep these,
   paint the rest green"). It is taken out of the hair parts (the hair under it is continued), split into pieces, and
   each piece is a rigid layer pinned to the lock it sits on: it follows that lock's swing and turn but never bends.
   If no usable drawing comes back, the pieces are cut from the illustration instead.
7. **Cuts the hair into locks**, one layer each (the bangs, the locks beside the face, the back hair), along the
   drawn lines between strands (a zone flood, then each lock grown up from its tip), with a still base under the
   front locks so a gap between swinging locks shows hair. Each lock is a two-stage pendulum that moves rigidly with
   the head and bends along its axis without stretching (after Keshin2D Unlimited's hair clumps): no rubbery warping.
8. Builds face, eyes, mouth and expressions from the hairless image with the regular builder below, and stacks
   back hair → body → face → front hair. Parts that still lie mostly outside where they belong are redrawn once.

The drawn parts are saved in the model folder (`gen/`, with `meta.json` holding the part quality). In the app,
パーツ → AIが描いたパーツ shows them with how much of each lies where the illustration has it; picked parts are drawn
again and the model is rebuilt from them, keeping the rig tuning and expressions added later. A redrawn part that fits
worse than the one it replaces is dropped. Turning, nodding and tilting at once are limited softly in sum (each
still reaches its full range alone), so the neck and collar do not split. During creation, parts under 80 % are redrawn automatically (two rounds).

### Cut from the illustration (fallback, or with the option off)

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
`tools/recorder` renders models side by side with the real engine on a fixed, slow head-turn script
(`MB_MODELS=<dir> npx vite --config tools/recorder/vite.config.ts`, then
`npx electron tools/recorder/capture.cjs "http://localhost:5199/?m=a,b&t=前,後&zoom=2" <frames> 1280 720` and ffmpeg).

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

Prior art we learned from: [Keshin2D Unlimited](https://github.com/sa2kiryo/Keshin2D-Unlimited) (drawing parts instead of cutting them, vowel lip sync, face and motion quality rules),
[pymatting](https://github.com/pymatting/pymatting) (foreground estimation),
[See-through](https://github.com/shitagaki-lab/see-through) (anime layer decomposition),
[Inochi Creator](https://github.com/Inochi2D/inochi-creator) (auto meshing),
[anime-segmentation](https://github.com/SkyTNT/anime-segmentation).

MIT License — see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for ported code.

## 改善の記録

回ごとの変更と、同じテスト絵（`~/Documents/mabataki-test/pg` の g1 / c2 / c3 / c3b、AI部品はキャッシュ）での数字。
`colerr` = 完成した合成画像と元の絵の平均色差（小さいほど元の絵に近い）。

### 2026-12-08 腕と体の判定の続き（v0.30.0）
- 片腕だけ描けた時: うまく描けた腕を体の中心で左右反転して、もう片方の場所の印に（描き直し用の印・塗りつぶしの範囲の両方）
- 描けなかった腕は、腕のない上半身ができた時に体全体の絵の「上半身にない所」から取る（腕は一番手前にあるので、腕自身の輪郭で取れる）（`arm-from-body`）。シオンで右腕が取れることを確認
- 両手を前で組んでいる時は、体全体の絵から取る腕を「両腕」1枚にして振らない（左右で切ると組んだ手が裂ける）
- 直した不具合: 下半身の絵が人物全体（頭まで）でも通っていた（手を組んだ男性。止まっていると隠れるが、頭つきの層が体の下にあった）→ 顔の所に絵があれば下半身ではないとして描き直し
- 上半身・下半身がキャラの輪郭から少しはみ出しているだけの時は、はみ出しを落として見た目の判定にかける（`body-trim`）。テストでは判定で落ち、新しく通ったものはない
- 未解決: 元の絵が太ももで切れている絵の下半身（AIが縮めて足先まで描く）。シオンはこのため体1枚のまま

### 2026-12-08 腕のレイヤー（v0.29.0）
- 上半身が腕ごと描かれ、腕の絵は両方うまく描けている時: 腕の絵の場所を上半身の絵の上で反対色（キーが緑なら紫）に塗りつぶし、「塗った所に後ろの服を描き足して」と頼む（`part:torsoFill`、`guides.torsoFill`）。腕が別レイヤーになった時だけ採用
- 「腕を消して」の頼み方では袖が半透明に残る・位置がずれる失敗ばかりだったが、塗った範囲を埋める頼み方は通る（金髪の子: 下半身・上半身・左腕・右腕に分かれ、見た目の判定も 0.015/0.000）
- 片方の腕しか描けていない時は使わない（シオンで試すと、塗った所に袖を描き直された）
- 下半身の新しい指示（v0.28）で描き直すと、手を組んだ男性も体が上下に分かれた

### 2026-12-08 残っていた課題（v0.28.0）
- 小さな飾り（ヘアピン）の色: 元の絵の色をそのまま使う（`acc-own-colour`。顔の2%未満の大きさ、または色が近い時）。オレンジに描き直されていた金色のピンが元どおりに
- 下半身の指示に「元の大きさ・位置のまま、画面の外は描かない（足や靴を描き足さない）」を追加 → 金髪の子の下半身が正しい大きさで描けた
- 体の部品の欠けは小さくても体全体の絵で補い（被覆 0.85〜0.995）、補ったあとは欠けを許さない（0.98）。見た目の判定に「違って見える一番大きなかたまり」（顔の面積比 0.045）を追加。金髪の子は上半身の絵が肩出しの服に描き替えられていたので、分けずに体1枚（正しい判断）
- 猫の目: 点の目の扱い（v0.26）で元どおりの見た目になっていることを確認
- 試してやめたもの: 袖ごと描かれた上半身を「腕と袖を外して」ともう一度編集させる二段階（4体中、使える結果なし。袖が半透明に残る・位置がずれる）

### 2026-12-08 体の分割の判定・小さな頭（v0.27.0）
- 体の部品の組み合わせで、手やスカートなど小さな欠けは体全体の絵から補う（`whole-body-patch`、被覆 85〜95% の時）
- 形だけでなく見た目も比べる: 部品ごとに「見えている部分」が体全体の絵と色で合っているか（`LOOK_DIFF` 0.3）。形の判定だけでは、AIが縮めて描いた下半身（太ももの所に描き足した靴が出る）や形の変わったスカートが通っていた。テストでは崩れた2体を落とし、良い分割（c2・t2・u3・s3）は通る
- 頭が小さい絵では後ろ髪も頭のまわりを切り出して描かせる（u1: 縮小 0.36 でぼやけ・長すぎ→元の位置・切り取りなし）
- 頭が小さい絵の細いヘアピンが「固い部分がない」と捨てられていた → 顔の大きさに合わせてしきい値を下げる

### 2026-12-08 いろいろなタイプ（v0.26.0）
テスト絵を追加: `pg/u1`（斜め向き・全身）`u2`（厚塗り）`u3`（翼・しっぽ・角の悪魔）`u4`（白猫のマスコット）`u5`（マイクを持つアイドル）
- 髪のないキャラ: AIに「髪のない絵」を頼むと猫をはげ頭にし、かつらと後ろ髪まで描いた → 最初に元の絵の色分けを描かせ、髪が1%未満なら髪まわりの部品を作らず元の絵から作る（画像AIも約13回少ない）。体は固いパーツで動かす。後ろの頭（耳）は後ろ髪扱いにせず顔と同じ動き（`build.ts` noHair）
- 点の目（塗りつぶしの楕円）: 「瞳のない目」をAIに描かせると別の大きな目になる → 目を分けず1枚のまま（まばたきはする）（`dot-eyes`）
- 頭が小さい絵（全身・斜め向き）: 髪だけを頼むとAIが髪を画面いっぱいに拡大し、縮めて戻すとぼやけ、頭の上に小さな顔の写りが残った → 前髪・横髪・頭の飾りは頭のまわりを切り出して描かせ、元の位置に縮めて戻す（`headBox`、頭が画面の35%未満の時）。位置合わせの縮小の下限も 0.4→0.22 に
- 元の位置に描けているのに服まで描き込んだ髪の絵を、縮めて別の場所に合わせていた（悪魔の子の髪が黒い服の柄に）→ 元の絵と色が合っている絵は位置合わせしない（`inplace`）。髪より大きく描かれた絵は、捨てずに髪の範囲だけ残す
- 翼・しっぽ（`part:wingsTail`、MbLayer.swing）: 翼は根元を軸にゆっくり羽ばたき、ジャンプ中は大きく速く。しっぽはゆらゆら揺れ、体の横の動きに遅れる。体の絵には翼・しっぽを入れないよう頼む
- 前髪の絵が背景に飛び出している所（髪の上の小さな頭の写りなど）は落とす
- v0.26.1: 髪なしの頭の後ろの層が、普通のキャラの「髪なし絵」からも作られて紛れ込んでいたのを除外

### 2026-12-08 SDキャラ・PSDの往復・権利の確認（v0.25.0）
- テスト絵を追加: `pg/s1`（2.5頭身・縦ロールのメイド）`s2`（2頭身・狐フードの男の子）`s3`（3頭身・膝までの黒髪の魔女）
- SD判定（`sd`）: 足まで枠の中にあり、頭（髪の上端からあごまで）が全体の3割以上。SDでは腕の長さ判定・腰の探し方・後ろ髪の長さ（あご〜長いを、あご下からの体の割合で）を切り替え、ジャンプの高さ・つぶれを少し大きく、体の揺れを少し小さく
- 後ろ髪の長さは元の絵の髪全体から読む（前髪の外だけだと、長い横髪の子が「あごまで」になっていた）。1回目の色分けからの読み取りもSDに対応
- 調べたこと: See-through（19パーツ分解・隠れた所の描き足し・パーツ間の重複や抜けを全体で調整）、Xでは「1枚絵からVTuber」が話題になる一方、イラストレーターから「自分の絵をAIツールに入れないで」という声。AIで分けたあと人が手直しするやり方が主流
- 作成画面に「自分の絵か、使う許可をもらった絵です」の確認（AIを使う時だけ。チェックするまで作れない。AIを使う時は絵が各AIサービスに送られることも表示）
- 手直ししたPSDを読み込む（書き出しメニュー）。テストで、書き出し→読み込みで 34/34 レイヤーが戻ることを確認
- 直したバグ: 「レイヤー分けPSD」の書き出しが失敗していた（レイヤー画像を crossOrigin なしで読み、キャンバスが読めなかった）

### 2026-12-08 後ろ髪は体の後ろまで（v0.24.0）
- オーナー指摘「髪は体の後ろも生成する必要がある」。6体を見ると g1・c2・t1・c3 は体の後ろまで描けていたが、t2・t3 はAIが長く描きすぎ、最後の手段の切り取りで体の後ろが欠けていた／形が崩れていた
- 1回目から髪の長さを伝える: 元の絵の色分けマップ（partmapOrig）を先に描かせ、髪の下端と顔から長さ（あご・首・胸・腰・長い）を読んで `part:hairBack?len=` で頼む
- 長い髪なのに体の後ろが描かれていない（見えている左右の髪の間・体に隠れた所の 80% 未満）なら描き直し対象（`back-behind`）
- 最後の手段の切り取りは、元の絵の髪より外にはみ出して見える所だけ。頭・体・前髪の後ろに隠れる所は残す（穴や体の後ろの欠けが出ない）
- 試してやめたもの: 後ろ髪への印付きの絵（AIが印付きの絵そのものを返す）、編集の頼み方（見えている所だけ残し、体の後ろを描かない）、見えている髪を参考画像に添える（長く描く癖は直らない）

### 2026-12-08 首のパーツと横髪の判定（v0.23.0）
- 上半身の絵に首が描かれない（AIが緑で塗る）ため体の分割が止まっていた → 首だけを別パーツで生成（`part:neck`）し、「首」レイヤーとして上半身の後ろに。首が細く、あごの下を埋めていれば上半身は首なしでも使う
- 横髪が前髪全体の絵より細く描かれて分割に落ちていた → 判定を「後ろ髪と合わせて元の絵の髪に穴がないか（97%以上）」に。前髪全体の 60% 以上は覆っていること
- 分けて描いた部品から、絵全体の薄い写り（細い線）を取り除く（`dropStrayLines`、v0.23.1）
- テスト6体: シオンの横髪が左右別レイヤーに、ツインテールの体が「下半身・首・上半身」に分かれた。腕はまだ（シオンは上半身に袖まで入っていて手が無い、金髪は下半身からスカートが抜ける）

### 2026-12-08 描き直しに手がかりを渡す（v0.22.0）
- 部品だけを描かせると、AIが人物ごと描く失敗が半分くらいある。2回目の描き直しでは手がかりを渡す
  - 印付きの絵: 元の絵で、残す部品の所だけ色のまま赤い枠で囲み、ほかを灰色にした画像を添える（`part:<名前>?guide`）。場所は1回目でうまくいった絵から出す（前髪全体の絵の左右＝横髪、体の絵と腕なし上半身の差＝腕）。`BuildResult.guides`
  - 後ろ髪の長さ: 元の絵の髪の下端があご・首・胸・腰のどこかを文章で伝える（`?len=`）。ボブに長い後ろ髪がつく失敗が直った（テスト: c2・c3・t2 の後ろ髪が切らずに使えるように）
- 部品の欠け（横髪の絵が空・腕が体全体）も描き直しの対象に。上半身に首が無い時は分けない（首の下から後ろ髪が見えるため）
- テスト6体（1回目→手がかり付き2回目）: 後ろ髪を切ったのは 4体→2体。腕は印付きで1本だけ描ける例が増えたが、組み合わせて体と同じ形になる所まではまだ届かない（上半身に首が描かれない）

### 2026-12-08 どのレイヤーも切り取らない（v0.21.0）
- オーナー指摘「髪の輪郭や飾りの所がくり抜かれている。全部のレイヤーはくり抜きなどないように画像生成する」
- 原因: AIが描いた後ろ髪は完全な1枚なのに、あとから元の絵の髪の範囲で輪郭を切る・飾りを抜く・前髪の下の毛束を消す・左右に切る、をしていた
- 新しく作るモデルは、レイヤーごとに画像AIで1枚ずつ描く: 前髪・左の横髪・右の横髪（`part:hairBangs/hairSideL/hairSideR`）、後ろ髪、上半身・下半身・左腕・右腕（`part:upperBody/lowerBody/armL/armR`）、頭の飾り。「この画像を編集して○○だけ残す」という頼み方（人物ごと描き直されにくい）
- 描いた絵は切らない（`complete`）。外に離れて浮いている小片だけ捨てる（`dropOutside`）。飾りを髪から抜く処理・後ろ髪の二重毛束の削除・左右分割はやめた
- 分けた絵が合わない時（横髪の絵に顔や体が入っている、腕の絵が体全体、首が無い、合わせると元の体と形が違う）は、切り分けずに前髪全体・体全体の1枚を使う
- 絵が元の絵の髪からはみ出している時（ボブに長い後ろ髪、前髪の絵が顔を覆う。`qw:` < 0.93/0.95）はアプリが描き直させ、それでもだめな時だけ最後の手段として、はみ出しを切る
- 体の線が後ろ髪に出る件は、体の輪郭に沿った細い帯だけ線を消す

### 2026-12-08 腕と後ろ髪（v0.20.0）
- ぴょんぴょんで腕がパタパタ開いていた（着地のつぶれを腕の開きにそのまま足していた）→ 着地で少し開くだけ、やわらかいばねで
- 腕や上半身が動くと後ろ髪に体の線が出た: AIが後ろ髪に、腕と体の輪郭と同じ所に毛束の線を描いている。体の下に隠れている後ろ髪は線のない髪色に（`back-behind-body`）
- 後ろ髪を左右2枚に（真ん中が頭・首・体に隠れている時だけ。`back-halves`）。それぞれ別の振り子で揺れる

### 2026-12-08 体を固いパーツに（v0.19.0）
- 体の動きをメッシュの変形（高さで重みを変えた回転・呼吸の伸び・着地のつぶれ）から、パーツごとの回転と移動だけに（`rig.rigid`）。新しく作ったモデルから。古いモデルは今までどおり
- 腕は「上腕」と「前腕・手」の2枚。前腕は上腕に重ねて描き、ひじで短くフェードさせる。前腕はひじを軸に、上腕の振りに遅れて動く（`Pose.arms2`）
- 胴は上半身と下半身（バストアップの絵でも下端の少し上で分ける。下端が浮かない）。下半身は上半身の下に長めに入れてあるので、上半身が動いても隙間ができない
- 呼吸は上半身ごと少し持ち上がるだけ、着地は上半身が少し沈むだけ（伸び縮みしない）

### 2026-12-08 全身モデルとレイヤーの追加（v0.18.0）
参考にしたもの: [See-through](https://github.com/shitagaki-lab/see-through)（1枚絵を最大23の意味のあるレイヤーに分解し、隠れた所も描き足す）、[Stretchy Studio](https://github.com/MangoLion/stretchystudio)（分けた腕・脚に骨を入れて動かす）、[iki](https://github.com/zeikar/iki)。
- 画像AIに「腕を外した体」を1枚追加で描かせ（`part:bodyNoArms`）、通常の体との色の差から腕を取り出す。腕の後ろの胴は描かれているので、腕が動いても穴があかない
- 腕は肩を軸に回る（`MbLayer.arm`、`Pose.arms`）。体の横移動・傾き・ジャンプに遅れてつく振り子。両手を前で組んでいる絵は「両腕」1枚で振らない
- 腕の取り出しが怪しい時（AIが袖を残した・手首から先だけ・構図が変わった q<0.85）は腕を分けない
- 全身の絵は胴の一番細い所を腰とし（`rig.plant`、`rig.hip`）、腰から膝にかけて動きを0にする。上半身と下半身は別レイヤーだが、継ぎ目では同じ動きをするので割れない
- 配信の「映す範囲」（全身／上半身／顔）。OBS の URL に `?frame=bust` でも指定できる
- テスト6体: 腕が分かれたのは g1・c2・t1。c3（手を組む・構図が変わった）、t2・t3（袖が残った）は腕を分けず上下だけ

### 2026-12-08 新しいテスト絵3体（v0.17.0）
テスト絵を追加（`pg/t1` 金髪ロングウェーブ＋星のヘアピン、`t2` 猫耳＋ベレー帽、`t3` 男性・低いポニーテール）。作り方は `~/Documents/mabataki-test/tools2/newcase.sh`（アプリと同じプロンプトで Gemini 3.1 Flash Image）。
- 猫耳がほぼ消えていた（色分けマップで耳が「髪」になり、頭の飾りを飾りの範囲に切っていた）→ 描いた飾りのうち、本物の飾りに触れていて元の絵と一致するものは丸ごと残す
- ベレー帽が前髪の1束に固定されて一緒に揺れていた → 髪の上端より上に出ている物（帽子・獣耳）は頭に固定
- ポニーテールの髪留めの周りに白い輪 → 飾りの絵が使えず元の絵から切った時、背景ごと切っていた。描いた髪に既に入っている時は切り出さない／切る時は髪なしの絵に無い画素だけ
- 金髪の横髪が揺れると顔の横に白い筋（背景）→ 後ろ髪が細く描かれていた所に、前髪の下だけ線なしの髪色を足す（横髪が顎より長い時だけ。短い髪だと顎の横からのぞく）
- 後ろ髪の二重の毛束を消した所で隙間ができる分は、後ろ髪の輪郭の内側なら戻す

### 2026-12-07 改善（v0.16.0）
- ツインテール（c2）の右の束に横一直線の継ぎ目 → 後ろ髪を前髪の外側で行ごとに切るルールが、ある高さで急に終わっていた。前髪のすぐ近く（2マージン以内）だけに限定（v0.16.1。5だと束の中に曲線の継ぎ目が出た）
- ツインテールのリボンが前髪に固定され、束だけが揺れて離れていた → リボンは重なりが一番大きい横髪に固定し、束はリボンの下から揺れる
- 前髪の下の髪（揺れた時に見える部分）を、線を抜いた近似色から、ぼかした髪色＋少し影に（筋状の明るいムラが出ない）
- キー無しで背景のある絵を作ると、背景が虫食いになった1枚になっていた → 背景が単色でない時は背景を消さない。作成画面で事前に知らせる

### 2026-12-07 改善（v0.15.0）
- 横髪が揺れると、前髪の土台に残っていた髪のコピーと輪郭線が取り残されて二重線になっていた → 土台は線を抜いた髪色だけにし、横髪の分はこめかみの高さまでに
- 後ろ髪の中に横髪と同じ毛束が描かれている（AIの描き方）→ 前髪の下にある細い毛束・先端は後ろ髪から外し、前髪の下は線なしの髪色に
- 横髪から切れ残った小さな切れ端（24×109px など）が単独で揺れて浮いていた → 隣の束に合流
- テスト絵 c2・c3 で崩れなし。サンプル（シオン）を作り直し

### 2026-12-07 改善1（v0.3.1）
- 色合わせ（`colourCurves`）: AIが描いた部品の色かぶりを元の絵に合わせる。colerr g1 4.96→4.14、c3 11.6→6.8、c3b 9.5→6.1、c2 24.1→22.7
  （c2 の残りは黒髪のツヤの描き方の違いで、色かぶりではない）
- 全体の緑抜き（`despillAll`）: 前髪のすき間に残る暗い緑の線（c2 の目の横の緑の点）を消す。元の絵に緑がある所（緑の目など）は残す
- 髪の穴埋め: 元の絵に髪があるのに、描いた部品が覆っていない所を元の絵の髪で埋める（c3 の頭頂の穴、c2 のツインテールの欠け 1492px）
- 確認用の比較動画ツール `tools/recorder`
- 直前の状態: `~/Documents/mabataki-test/r1/pre/`（parts.ts, imageops.ts）
