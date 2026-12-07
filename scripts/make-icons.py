"""Renders the Mabataki mark (orange tile + almond eye) into build/icon.png / .icns / .ico.
usage: python3 scripts/make-icons.py   (needs pillow; iconutil on macOS for .icns)"""
import os, subprocess, shutil
from PIL import Image, ImageDraw

S = 4096
OUT = os.path.join(os.path.dirname(__file__), '..', 'build')

def bez(p0, p1, p2, p3, n=64):
    pts = []
    for k in range(n + 1):
        t = k / n
        a = (1 - t) ** 3; b = 3 * (1 - t) ** 2 * t; c = 3 * (1 - t) * t * t; d = t ** 3
        pts.append((a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0], a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1]))
    return pts

def mark(size, pad):
    im = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    m = pad * S
    span = S - 2 * m
    u = lambda v: m + v / 24 * span
    d.rounded_rectangle([m, m, S - m, S - m], radius=span * 0.235, fill=(255, 90, 31, 255))
    eye = bez((4.5, 12.4), (6.7, 8.8), (9.3, 7.2), (12, 7.2)) + bez((12, 7.2), (14.7, 7.2), (17.3, 8.8), (19.5, 12.4)) \
        + bez((19.5, 12.4), (17.3, 15.8), (14.7, 17.4), (12, 17.4)) + bez((12, 17.4), (9.3, 17.4), (6.7, 15.8), (4.5, 12.4))
    d.polygon([(u(x), u(y)) for x, y in eye], fill=(28, 10, 3, 255))
    r = 2.7 / 24 * span
    d.ellipse([u(12.6) - r, u(12.2) - r, u(12.6) + r, u(12.2) + r], fill=(255, 90, 31, 255))
    r = 0.9 / 24 * span
    d.ellipse([u(13.6) - r, u(11.2) - r, u(13.6) + r, u(11.2) + r], fill=(255, 255, 255, 255))
    return im.resize((size, size), Image.LANCZOS)

os.makedirs(OUT, exist_ok=True)
# macOS: the tile sits inside the 1024 canvas with the standard ~10% margin
mark(1024, 0.098).save(os.path.join(OUT, 'icon.png'))
iconset = os.path.join(OUT, 'icon.iconset')
os.makedirs(iconset, exist_ok=True)
for s in [16, 32, 128, 256, 512]:
    mark(s, 0.098).save(os.path.join(iconset, f'icon_{s}x{s}.png'))
    mark(s * 2, 0.098).save(os.path.join(iconset, f'icon_{s}x{s}@2x.png'))
if shutil.which('iconutil'):
    subprocess.run(['iconutil', '-c', 'icns', iconset, '-o', os.path.join(OUT, 'icon.icns')], check=True)
shutil.rmtree(iconset)
# Windows: full-bleed tile
mark(256, 0.02).save(os.path.join(OUT, 'icon.ico'), sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
mark(512, 0.0).save(os.path.join(OUT, 'mark-512.png'))
print('ok')
