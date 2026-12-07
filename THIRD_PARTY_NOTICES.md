# Third-party notices

## Keshin2D Unlimited

`src/renderer/src/tracking/vowel.ts` (vowel estimation by LPC formants) is ported from `js/lipsync.js` of
https://github.com/sa2kiryo/Keshin2D-Unlimited. The face-edit prompt rules in `src/main/ai.ts` (no teeth, mouth no
wider than when closed, describe movements instead of emotions) and the hair damping target follow its
`partsgen/KNOWHOW.md`. Drawing the hairless character, front hair, back hair and neck-down body as separate
images (`src/main/prompts.ts`, `src/renderer/src/pipeline/parts.ts`) follows the method of its `partsgen/`
(prompts written anew for Gemini; no code copied). The hair-lock motion in `src/renderer/src/engine/deform.ts`
(`deformLock`: length-preserving cantilever bend, still first part, soft swing limits) and the two-stage lock
pendulum in `animator.ts` follow `js/hair.js` of Keshin2D Unlimited. The look-at model (eyes first, head after with a
short lag, a blink on long gaze shifts, a little tilt when turning), the blink shape and the self-acting mode
(`src/renderer/src/engine/autoact.ts`) follow the ideas of its `js/input.js` (no code copied).

```
MIT License

Copyright (c) 2026 ろてじん
Copyright (c) 2026 Kakko

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## pymatting

`estimateForeground` in `src/renderer/src/pipeline/imageops.ts` ports `estimate_foreground_ml` from
https://github.com/pymatting/pymatting (MIT License, Copyright (c) 2020 Thomas Germer).

## MediaPipe

Face tracking uses MediaPipe Tasks Vision (Apache License 2.0).
