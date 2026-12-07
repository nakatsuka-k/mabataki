// Japanese is the source language; English is laid over the rendered page. A MutationObserver swaps text nodes and a
// few attributes (title, placeholder, aria-label, alt) through a dictionary, so components keep plain Japanese text and
// nothing has to be threaded through them. Templates ("{}" = any text) cover strings built at run time.
export type Lang = 'ja' | 'en'

type Dict = Record<string, string>

const ATTRS = ['title', 'placeholder', 'aria-label', 'alt']
const JP = /[぀-ヿ一-鿿]/

let dict: Dict = {}
let templates: { re: RegExp; to: string }[] = []
let lang: Lang = 'ja'
let observer: MutationObserver | null = null
// what each node / attribute said before it was translated
// (and what we last wrote there: anything else means the page wrote a new original)
const origText = new WeakMap<Text, { o: string; w: string }>()
const origAttr = new WeakMap<Element, Record<string, { o: string; w: string }>>()
let origTitle = ''
const listeners = new Set<(l: Lang) => void>()

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function setDictionary(d: Dict) {
  dict = {}
  templates = []
  for (const [ja, en] of Object.entries(d)) {
    if (ja.startsWith('TPL:')) {
      const parts = ja.slice(4).split('{}')
      if (parts.length < 2) continue
      templates.push({ re: new RegExp('^' + parts.map(escapeRe).join('(.+?)') + '$', 's'), to: en })
    } else dict[ja] = en
  }
  // longer templates first: the most specific wins
  templates.sort((a, b) => b.re.source.length - a.re.source.length)
}

export function translate(s: string): string {
  if (lang === 'ja' || !JP.test(s)) return s
  const lead = s.match(/^\s*/)![0]
  const trail = s.match(/\s*$/)![0]
  const core = s.trim()
  const hit = dict[core]
  if (hit !== undefined) return lead + hit + trail
  for (const t of templates) {
    const m = core.match(t.re)
    if (m) {
      let i = 0
      return lead + t.to.replace(/\{\}/g, () => translate(m[++i] ?? '')) + trail
    }
  }
  return s
}

function skip(el: Element | null) {
  return !!el?.closest('input, textarea, [data-notr], script, style, code')
}

function doText(n: Text) {
  if (skip(n.parentElement)) return
  const cur = n.data
  let r = origText.get(n)
  if (!r || cur !== r.w) r = { o: cur, w: cur }
  const want = lang === 'ja' ? r.o : translate(r.o)
  r.w = want
  origText.set(n, r)
  if (cur !== want) n.data = want
}

function doAttrs(el: Element) {
  if (el.closest('[data-notr]')) return
  let o = origAttr.get(el)
  for (const a of ATTRS) {
    const cur = el.getAttribute(a)
    if (cur == null) continue
    o ??= {}
    if (!o[a] || cur !== o[a].w) o[a] = { o: cur, w: cur }
    const want = lang === 'ja' ? o[a].o : translate(o[a].o)
    o[a].w = want
    if (cur !== want) el.setAttribute(a, want)
  }
  if (o) origAttr.set(el, o)
}

function walk(root: Node) {
  if (root.nodeType === Node.TEXT_NODE) return doText(root as Text)
  if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_NODE) return
  if (root.nodeType === Node.ELEMENT_NODE) doAttrs(root as Element)
  const it = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT)
  let n: Node | null
  while ((n = it.nextNode())) {
    if (n.nodeType === Node.TEXT_NODE) doText(n as Text)
    else doAttrs(n as Element)
  }
}

function run(muts: MutationRecord[]) {
  observer?.disconnect()
  for (const m of muts) {
    if (m.type === 'characterData') doText(m.target as Text)
    else if (m.type === 'attributes') doAttrs(m.target as Element)
    else m.addedNodes.forEach(walk)
  }
  observe()
}

function observe() {
  observer?.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS })
}

export function startI18n(d: Dict, initial: Lang) {
  setDictionary(d)
  lang = initial
  document.documentElement.lang = lang
  observer = new MutationObserver(run)
  origTitle = document.title
  walk(document.body)
  document.title = translate(origTitle)
  observe()
}

export function setLang(l: Lang) {
  if (l === lang) return
  lang = l
  document.documentElement.lang = l
  observer?.disconnect()
  walk(document.body)
  if (origTitle) document.title = translate(origTitle)
  observe()
  listeners.forEach((f) => f(l))
}

export const getLang = () => lang
export const onLang = (f: (l: Lang) => void) => {
  listeners.add(f)
  return () => listeners.delete(f)
}
