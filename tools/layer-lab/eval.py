"""Composites the built layers and reports edge-quality metrics + zoom sheets.

usage: .venv/bin/python -I eval.py <outdir> <tag>
"""
import json, sys
import numpy as np
from PIL import Image

W, H = 896, 1200
out = sys.argv[1] if len(sys.argv) > 1 else 'out'
tag = sys.argv[2] if len(sys.argv) > 2 else 'cur'
meta = json.load(open(f'{out}/meta.json'))

def load(l):
    a = np.frombuffer(open(f"{out}/{l['id']}.rgba", 'rb').read(), np.uint8).reshape(l['ih'], l['iw'], 4).astype(np.float32) / 255
    return a

SHOW = {'body', 'hairBack', 'hairAcc', 'face', 'eye', 'mouth', 'hairFront'}

def composite(bg, offsets=None):
    """Premultiplied 'over' compositing, layer order as stored (= draw order)."""
    acc = np.zeros((H, W, 3), np.float32)
    A = np.zeros((H, W), np.float32)
    for l in meta['layers']:
        if l['role'] not in SHOW:
            continue
        img = load(l)
        dx, dy = (offsets or {}).get(l['role'], (0, 0))
        r = l['rect']
        x0, y0 = r['x'] + dx, r['y'] + dy
        sx0, sy0 = max(0, -x0), max(0, -y0)
        x0c, y0c = max(0, x0), max(0, y0)
        x1c, y1c = min(W, x0 + l['iw']), min(H, y0 + l['ih'])
        if x1c <= x0c or y1c <= y0c:
            continue
        sub = img[sy0:sy0 + (y1c - y0c), sx0:sx0 + (x1c - x0c)]
        a = sub[..., 3:4]
        pre = sub[..., :3] * a
        acc[y0c:y1c, x0c:x1c] = pre + acc[y0c:y1c, x0c:x1c] * (1 - a)
        A[y0c:y1c, x0c:x1c] = a[..., 0] + A[y0c:y1c, x0c:x1c] * (1 - a[..., 0])
    bgc = np.array(bg, np.float32) / 255
    return acc + bgc * (1 - A[..., None]), A, acc

def lum(c):
    return c[..., 0] * 0.3 + c[..., 1] * 0.59 + c[..., 2] * 0.11

# --- metrics -------------------------------------------------------------
comp_k, A, pre = composite((0, 0, 0))
comp_w, _, _ = composite((255, 255, 255))
un = np.where(A[..., None] > 1e-3, pre / np.maximum(A[..., None], 1e-3), 0)
L = lum(un) * 255
band = (A > 0.03) & (A < 0.97)
solid = A >= 0.97
# reference: darkest solid pixel within 3px (silhouettes are lineart)
from numpy.lib.stride_tricks import sliding_window_view
pad = 3
Ls = np.where(solid, L, 999)
Lp = np.pad(Ls, pad, constant_values=999)
ref = sliding_window_view(Lp, (2 * pad + 1, 2 * pad + 1)).min(axis=(2, 3))
has = ref < 999
excess = np.clip(L - ref - 25, 0, None)
sel = band & has
halo = float((excess[sel] * A[sel]).mean()) if sel.any() else 0.0
# bright fringe: solid pixels touching transparency whose colour is near-white while being on the silhouette
outside = A < 0.03
Op = np.pad(outside, 1)
touch = Op[:-2, 1:-1] | Op[2:, 1:-1] | Op[1:-1, :-2] | Op[1:-1, 2:]
rim = solid & touch
white_rim = float(((L > 215) & rim).sum() / max(1, rim.sum()))
# jaggedness of the silhouette: fraction of band pixels vs contour length (soft edges => ~1-2)
contour = int(rim.sum())
softness = float(band.sum() / max(1, contour))

# seam test: shift head parts like a yaw turn and count see-through holes inside the silhouette
offs = {'hairFront': (9, 0), 'face': (5, 0), 'eye': (7, 0), 'mouth': (6, 0), 'hairBack': (-3, 0), 'hairAcc': (-3, 0)}
comp_s, As, _ = composite((255, 0, 255), offs)
import importlib.util as _u, os as _o; _s=_u.spec_from_file_location("dt", _o.path.join(_o.path.dirname(_o.path.abspath(__file__)), "scipy_free_dt.py")); _m=_u.module_from_spec(_s); _s.loader.exec_module(_m); interior=_m.interior
rest_inside = interior(A > 0.5, 12)
holes = rest_inside & (As < 0.9)
seam = int(holes.sum())

res = {'tag': tag, 'halo': round(halo, 3), 'white_rim': round(white_rim, 4), 'softness': round(softness, 3), 'seam_px': seam}
print(json.dumps(res))

# --- sheets --------------------------------------------------------------
def crop(img, x, y, s=96, z=4):
    c = (np.clip(img[y:y + s, x:x + s], 0, 1) * 255).astype(np.uint8)
    return Image.fromarray(c).resize((s * z, s * z), Image.NEAREST)

spots = [(300, 300), (250, 560), (430, 120), (330, 220), (400, 380), (560, 300)]
tiles = []
for (x, y) in spots:
    tiles += [crop(comp_k, x, y), crop(comp_s, x, y)]
cols = 4
tw = tiles[0].width
sheet = Image.new('RGB', (cols * tw + (cols - 1) * 6, ((len(tiles) + cols - 1) // cols) * (tw + 6)), (40, 40, 40))
for i, t in enumerate(tiles):
    sheet.paste(t, ((i % cols) * (tw + 6), (i // cols) * (tw + 6)))
sheet.save(f'{out}/zoom_{tag}.png')
Image.fromarray((np.clip(comp_k, 0, 1) * 255).astype(np.uint8)).save(f'{out}/full_black_{tag}.png')
Image.fromarray((np.clip(comp_s, 0, 1) * 255).astype(np.uint8)).save(f'{out}/full_shift_{tag}.png')

# seam map: red = see-through after the yaw shift
vis = (np.clip(comp_s, 0, 1) * 255).astype(np.uint8).copy()
vis[holes] = (255, 0, 0)
ys, xs = np.nonzero(holes)
if len(ys):
    y0, y1 = max(0, ys.min() - 20), min(H, ys.max() + 20)
    x0, x1 = max(0, xs.min() - 20), min(W, xs.max() + 20)
    Image.fromarray(vis[y0:y1, x0:x1]).save(f'{out}/seams_{tag}.png')
    print('seam bbox', x0, y0, x1, y1)
