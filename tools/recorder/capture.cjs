// electron capture.cjs <url> <outDir> <w> <h> [caption]  — writes frame PNGs (30 fps) for ffmpeg
const { app, BrowserWindow } = require('electron')
const fs = require('fs')
const [url, out, w, h, cap] = process.argv.slice(2)
app.dock?.hide()
app.whenReady().then(async () => {
  fs.mkdirSync(out, { recursive: true })
  const win = new BrowserWindow({ width: +w, height: +h, show: false, useContentSize: true, webPreferences: { backgroundThrottling: false } })
  await win.loadURL(url)
  for (let i = 0; i < 200 && !(await win.webContents.executeJavaScript('!!window.ready')); i++) await new Promise((r) => setTimeout(r, 100))
  if (cap) await win.webContents.executeJavaScript(`caption(${JSON.stringify(cap)})`)
  const dur = await win.webContents.executeJavaScript('window.duration')
  const n = Number(process.env.MB_FRAMES ?? Math.round(dur * 30))
  for (let k = 0; k < n; k++) {
    await win.webContents.executeJavaScript('step()')
    const img = await win.webContents.capturePage()
    fs.writeFileSync(`${out}/f${String(k).padStart(5, '0')}.png`, img.toPNG())
  }
  app.exit(0)
})
