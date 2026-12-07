import { useEffect } from 'react'
import { refreshList } from './modelio'
import { useApp } from './store'
import { live } from './live'
import { startI18n } from './i18n'
import EN from './en.json'
import Home from './views/Home'
import Create from './views/Create'
import Studio from './views/Studio'
import SettingsModal from './views/Settings'

export default function App() {
  const { view, settingsOpen, toast, set } = useApp()

  useEffect(() => {
    window.mb.settings.get().then((r: { settings: never; keys: never; platform: string; version: string }) => {
      set({ settings: r.settings, keys: r.keys, platform: r.platform, version: r.version })
      live.idleMode = (r.settings as { idleMode?: typeof live.idleMode }).idleMode ?? 'mouse'
      live.frame = (r.settings as { frame?: typeof live.frame }).frame ?? 'full'
      const lang = (r.settings as { lang?: string }).lang
      startI18n(EN as Record<string, string>, lang === 'ja' || lang === 'en' ? lang : navigator.language.toLowerCase().startsWith('ja') ? 'ja' : 'en')
    })
    refreshList()
  }, [set])

  return (
    <>
      {view === 'home' && <Home />}
      {view === 'create' && <Create />}
      {view === 'studio' && <Studio />}
      {settingsOpen && <SettingsModal />}
      {toast && (
        <div key={toast.id} className={`toast ${toast.err ? 'err' : ''}`}>
          {toast.text}
        </div>
      )}
    </>
  )
}
