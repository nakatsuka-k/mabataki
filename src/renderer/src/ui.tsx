import { useEffect, useRef, type ReactNode } from 'react'
import { ICONS } from './icons'

export function Logo({ size = 22 }: { size?: number }) {
  // An almond eye that blinks every few seconds — the whole product in one mark.
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden className="logo">
      <rect x="0" y="0" width="24" height="24" rx="6" fill="#2f6fd0" />
      <g className="logo-lid">
        <path d="M4.5 12.4c2.2-3.6 4.8-5.2 7.5-5.2s5.3 1.6 7.5 5.2c-2.2 3.4-4.8 5-7.5 5s-5.3-1.6-7.5-5z" fill="#fff" />
        <circle cx="12.6" cy="12.2" r="2.9" fill="#23263b" />
        <circle cx="13.6" cy="11.2" r="0.9" fill="#fff" />
      </g>
      <style>{`.logo-lid{transform-origin:12px 12.4px;animation:mbblink 5s infinite}@keyframes mbblink{0%,92%,100%{transform:scaleY(1)}95%{transform:scaleY(.08)}}`}</style>
    </svg>
  )
}

const paths = ICONS

export function Icon({ name, size = 16, stroke = 1.7 }: { name: keyof typeof paths | string; size?: number; stroke?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={stroke} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={paths[name] ?? ''} />
    </svg>
  )
}

/** A small (i) that shows the explanation on hover, instead of a paragraph of help text. */
export function Hint({ text }: { text: string }) {
  return (
    <span className="hint" title={text} tabIndex={0} aria-label={text}>
      <Icon name="info" size={13} />
    </span>
  )
}

export function Slider(props: { name: string; value: number; min: number; max: number; step?: number; onChange: (v: number) => void; fmt?: (v: number) => string }) {
  const { name, value, min, max, step = 0.01, onChange, fmt } = props
  const p = ((value - min) / (max - min)) * 100
  return (
    <div className="slider">
      <span className="name">{name}</span>
      <span className="val">{fmt ? fmt(value) : value.toFixed(2)}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        style={{ ['--p' as string]: `${p}%` }}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        onDoubleClick={() => onChange((min + max) / 2)}
      />
    </div>
  )
}

export function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label?: string }) {
  return <button className={`toggle ${on ? 'on' : ''}`} role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)} />
}

export function Seg<T extends string>({ value, options, onChange }: { value: T; options: [T, ReactNode][]; onChange: (v: T) => void }) {
  return (
    <div className="seg">
      {options.map(([v, l]) => (
        <button key={v} className={v === value ? 'on' : ''} onClick={() => onChange(v)}>
          {l}
        </button>
      ))}
    </div>
  )
}

/** Closes on outside click / Escape. */
export function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close()
    }
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close()
    setTimeout(() => window.addEventListener('mousedown', onDown), 0)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open, close])
  return ref
}

export const timeAgo = (t: number) => {
  const s = (Date.now() - t) / 1000
  if (s < 60) return 'たった今'
  if (s < 3600) return `${Math.floor(s / 60)}分前`
  if (s < 86400) return `${Math.floor(s / 3600)}時間前`
  return new Date(t).toLocaleDateString(document.documentElement.lang === 'en' ? 'en-US' : 'ja-JP', { month: 'short', day: 'numeric' })
}
