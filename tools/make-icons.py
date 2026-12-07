"""App / site icons from the logo geometry (src/renderer/src/ui.tsx). Needs Pillow; macOS iconutil for .icns.
usage: python make-icons.py   (writes build/icon.png, build/mark-512.png, build/icon.ico, build/icon.icns, site/public/favicon.png)"""
import os, subprocess, shutil, tempfile
from PIL import Image, ImageDraw

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
BLUE, INK, WHITE = (47, 111, 208, 255), (35, 38, 59, 255), (255, 255, 255, 255)


def mark(size):
    S = size * 4
    k = S / 24
    im = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle((0, 0, S - 1, S - 1), radius=6 * k, fill=BLUE)
    # almond eye: two arcs approximated by polygons (same curve as the SVG path)
    import math
    pts = []
    for t in [i / 40 for i in range(41)]:
        x = 4.5 + 15 * t
        pts.append((x * k, (12.4 - 5.2 * math.sin(math.pi * t)) * k))
    for t in [i / 40 for i in range(41)]:
        x = 19.5 - 15 * t
        pts.append((x * k, (12.4 + 5.0 * math.sin(math.pi * t)) * k))
    d.polygon(pts, fill=WHITE)
    r = 2.9 * k
    d.ellipse((12.6 * k - r, 12.2 * k - r, 12.6 * k + r, 12.2 * k + r), fill=INK)
    r = 0.9 * k
    d.ellipse((13.6 * k - r, 11.2 * k - r, 13.6 * k + r, 11.2 * k + r), fill=WHITE)
    return im.resize((size, size), Image.LANCZOS)


b = os.path.join(ROOT, 'build')
mark(1024).save(os.path.join(b, 'icon.png'))
mark(512).save(os.path.join(b, 'mark-512.png'))
mark(64).save(os.path.join(ROOT, 'site', 'public', 'favicon.png'))
mark(256).save(os.path.join(b, 'icon.ico'), sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
if shutil.which('iconutil'):
    tmp = tempfile.mkdtemp()
    iset = os.path.join(tmp, 'icon.iconset')
    os.makedirs(iset)
    for s in [16, 32, 128, 256, 512]:
        mark(s).save(os.path.join(iset, f'icon_{s}x{s}.png'))
        mark(s * 2).save(os.path.join(iset, f'icon_{s}x{s}@2x.png'))
    subprocess.run(['iconutil', '-c', 'icns', iset, '-o', os.path.join(b, 'icon.icns')], check=True)
print('ok')
