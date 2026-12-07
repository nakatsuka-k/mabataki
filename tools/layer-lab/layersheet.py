import json,sys
import numpy as np
from PIL import Image
out=sys.argv[1]; roles=sys.argv[2].split(',')
m=json.load(open(f'{out}/meta.json'))
tiles=[]
for l in m['layers']:
    if l['role'] not in roles: continue
    a=np.frombuffer(open(f"{out}/{l['id']}.rgba",'rb').read(),np.uint8).reshape(l['ih'],l['iw'],4).astype(np.float32)/255
    canvas=np.zeros((1200,896,3),np.float32); canvas[:]=(1,0,1)
    r=l['rect']; al=a[...,3:4]
    canvas[r['y']:r['y']+l['ih'],r['x']:r['x']+l['iw']]=a[...,:3]*al+canvas[r['y']:r['y']+l['ih'],r['x']:r['x']+l['iw']]*(1-al)
    tiles.append(Image.fromarray((canvas*255).astype(np.uint8)).resize((448,600)))
s=Image.new('RGB',(448*len(tiles),600))
for i,t in enumerate(tiles): s.paste(t,(i*448,0))
s.save(sys.argv[3])
