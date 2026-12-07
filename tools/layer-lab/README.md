# layer-lab

Offline checks for the layer builder (`src/renderer/src/pipeline`). It runs the exact app code under Node and
scores the result, so edge/seam changes can be compared with numbers instead of eyeballing.

```sh
# a case = folder with orig / partmap / eyesClosed / mouthOpen as raw 896x1200 RGBA (.rgba)
npx jiti tools/layer-lab/build.ts cases/girl1          # -> cases/girl1/out/*.rgba + meta.json
python3 tools/layer-lab/eval.py cases/girl1/out girl1  # needs numpy + pillow
```

Drawn-parts builds (the default in the app) run with `npx jiti tools/layer-lab/parts.ts cases/<name>`; the case
then also needs `nohair`, `front`, `back`, `body` and `partmapOrig` (the part map of the illustration itself).
Notes in `meta.json` show refits (`refit:front:0.66` = the model drew the part zoomed, scaled back by 0.66) and
part quality (`q:front:0.90`, share of the part lying where the illustration has it; < 0.8 is redrawn in the app).

`eval.py` prints:

| metric | meaning | good |
| --- | --- | --- |
| `halo` | brightness of the soft silhouette rim above the nearest outline, composited on black | < 10 |
| `white_rim` | share of opaque rim pixels that are near-white (paper left on the edge) | < 0.02 |
| `seam_px` | see-through pixels deep inside the body after a fake head turn (layers shifted) | small |

and writes `zoom_*.png` (rest vs turned crops), `full_black_*.png`, `full_shift_*.png` and `seams_*.png`.
`layersheet.py <out> body,hairBack,face,hairFront sheet.png` shows single layers on magenta.
