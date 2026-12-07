# layer-lab

Offline checks for the layer builder (`src/renderer/src/pipeline`). It runs the exact app code under Node and
scores the result, so edge/seam changes can be compared with numbers instead of eyeballing.

```sh
# a case = folder with orig / partmap / eyesClosed / mouthOpen as raw 896x1200 RGBA (.rgba)
npx jiti tools/layer-lab/build.ts cases/girl1          # -> cases/girl1/out/*.rgba + meta.json
python3 tools/layer-lab/eval.py cases/girl1/out girl1  # needs numpy + pillow
```

`eval.py` prints:

| metric | meaning | good |
| --- | --- | --- |
| `halo` | brightness of the soft silhouette rim above the nearest outline, composited on black | < 10 |
| `white_rim` | share of opaque rim pixels that are near-white (paper left on the edge) | < 0.02 |
| `seam_px` | see-through pixels deep inside the body after a fake head turn (layers shifted) | small |

and writes `zoom_*.png` (rest vs turned crops), `full_black_*.png`, `full_shift_*.png` and `seams_*.png`.
`layersheet.py <out> body,hairBack,face,hairFront sheet.png` shows single layers on magenta.
