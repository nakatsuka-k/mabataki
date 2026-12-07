import { defineConfig } from 'vite'
import { resolve } from 'node:path'

// Side-by-side recorder for before/after checks. Models are plain folders (model.json + images/) under
// MB_MODELS (default ./models), served at /m/<name>/.
export default defineConfig({
  root: __dirname,
  publicDir: process.env.MB_MODELS ?? resolve(__dirname, 'models'),
  server: { port: 5199, strictPort: true, fs: { allow: [resolve(__dirname, '../..')] } }
})
