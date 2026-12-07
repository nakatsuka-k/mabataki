import { defineConfig } from 'vite'
import { resolve } from 'node:path'

// Landing page for mabataki.pages.dev. Reuses the app's engine directly from ../src.
export default defineConfig({
  root: __dirname,
  publicDir: resolve(__dirname, 'public'),
  build: { outDir: resolve(__dirname, 'dist'), emptyOutDir: true, assetsInlineLimit: 0 },
  server: { fs: { allow: [resolve(__dirname, '..')] } }
})
