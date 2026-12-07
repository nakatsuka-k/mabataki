#!/bin/sh
# Copies resources/sample.mbtk into site/public/sample for the landing page, with the layers as WebP
# (about a third of the PNG size; the page only needs model.json and the layer images).
set -e
cd "$(dirname "$0")/.."
out=site/public/sample
rm -rf "$out" && mkdir -p "$out"
unzip -q resources/sample.mbtk -d "$out"
rm -rf "$out/source.png" "$out/original.png" "$out/labels.png" "$out/thumb.png" "$out/gen"
for f in "$out"/images/*.png; do
  cwebp -quiet -q 92 -alpha_q 100 -exact "$f" -o "${f%.png}.webp" && rm "$f"
done
sed -i.bak 's/\.png"/.webp"/g' "$out/model.json" && rm "$out/model.json.bak"
du -sh "$out"
