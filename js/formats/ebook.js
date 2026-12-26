// EPUB, PDF, Kindle (MOBI / AZW / AZW3), FB2, CBZ — rendered by foliate-js.
import { extOf, startsWith } from '../util.js'
import * as bionic from '../bionic.js'

const EXT = ['epub', 'pdf', 'mobi', 'azw', 'azw3', 'prc', 'fb2', 'fbz', 'fb2.zip', 'cbz']

const PALETTES = {
  light: { bg: '#fffdf8', fg: '#23201b', link: '#9a3f1b' },
  sepia: { bg: '#f4ead5', fg: '#3b2f20', link: '#8a3f12' },
  dark:  { bg: '#1b1a18', fg: '#dcd6cb', link: '#f0a57f' },
  night: { bg: '#000000', fg: '#b8946a', link: '#d39a62' },   // dim amber on black
}

const FONTS = {
  publisher: null,
  serif: 'Georgia, "Iowan Old Style", "Palatino Linotype", "Book Antiqua", Cambria, serif',
  sans: 'system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif',
  clear: 'Verdana, "Atkinson Hyperlegible", Tahoma, "DejaVu Sans", sans-serif',
}

const WIDTHS = { narrow: '520px', normal: '720px', wide: '1100px' }

const NAV_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', ' '])

/**
 * Scroll mode: the engine shows one chapter at a time, so the mouse wheel / a
 * swipe used to stop dead at a chapter's end. Keep pushing past the end (or the
 * start) and the next (previous) chapter loads. A small push is needed first so
 * you don't skip chapters by accident.
 */
function createOverscroll(view) {
  const PUSH = 220          // px of extra wheel/swipe needed at an edge
  let pushed = 0, dirSeen = 0, resetTimer, busy = false, touchY = null
  const r = () => view.renderer
  const atEnd = () => r().viewSize - r().end <= 2
  const atStart = () => r().start <= 1
  const go = async dir => {
    if (busy) return
    busy = true
    pushed = 0
    try { await (dir > 0 ? view.next() : view.prev()) } finally { setTimeout(() => { busy = false }, 400) }
  }
  const feed = dy => {
    if (!r()?.scrolled || busy || !dy) return
    const dir = Math.sign(dy)
    const atEdge = dir > 0 ? atEnd() : atStart()
    if (!atEdge || dir !== dirSeen) { pushed = 0; dirSeen = dir; if (!atEdge) return }
    pushed += Math.abs(dy)
    clearTimeout(resetTimer)
    resetTimer = setTimeout(() => { pushed = 0 }, 600)
    if (pushed >= PUSH) go(dir)
  }
  return {
    watch(target) {
      target.addEventListener('wheel', e => feed(e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY), { passive: true })
      target.addEventListener('touchstart', e => { touchY = e.touches[0]?.clientY ?? null }, { passive: true })
      target.addEventListener('touchend', e => {
        if (touchY == null || !r()?.scrolled) return
        const dy = touchY - (e.changedTouches[0]?.clientY ?? touchY)
        touchY = null
        if (Math.abs(dy) < 80) return
        const dir = Math.sign(dy)
        if (dir > 0 ? atEnd() : atStart()) go(dir)
      }, { passive: true })
    },
  }
}

// ---------------- zoom mode (PDF, comics, fixed-layout books) ----------------
const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4]
const ZOOM_KEY = 'barblib.zoom'
// The zoom is remembered per book, on this device only: it depends on the screen.
const savedZooms = () => { try { return JSON.parse(localStorage.getItem(ZOOM_KEY) || '{}') } catch { return {} } }
function saveZoom(id, value) {
  const { [id]: _, ...rest } = savedZooms()
  const entries = [...Object.entries(rest), [id, value]].slice(-300)
  try { localStorage.setItem(ZOOM_KEY, JSON.stringify(Object.fromEntries(entries))) } catch { /* private mode */ }
}

function createZoom(view, file, container) {
  const r = () => view.renderer
  const id = `${file.name}|${file.size}`
  let on = false
  // 'text' (text block fills the screen), 'column' (half of it does) or a number
  let kind = savedZooms()[id] ?? 'text'
  const fits = k => k === 'text' || k === 'column'
  let factor = 1
  let pinching = null
  const changed = () => container.dispatchEvent(new CustomEvent('zoom-change', { bubbles: true }))
  const box = i => view.book.getTextBox?.(i) ?? null

  // Text width: the same zoom for the whole book, from the widest text on sample pages
  let textFraction = null
  async function textFactor(columns) {
    const n = view.book.sections.length
    textFraction ??= (async () => {
      const picks = [...new Set(Array.from({ length: 9 }, (_, i) => Math.floor(n * (0.08 + i * 0.105))))].filter(i => i < n)
      const widths = (await Promise.all(picks.map(box))).filter(Boolean).map(b => b.right - b.left).sort((a, b) => a - b)
      return widths.length ? widths[Math.max(0, widths.length - (widths.length > 4 ? 2 : 1))] : null
    })()
    const fraction = await textFraction
    if (!fraction) return columns
    const screen = r().clientWidth || innerWidth
    // on a wide PC screen, don't blow the text up to the full window
    return Math.max(0.5, Math.min(4, Math.min(screen, 900) / screen / (fraction / columns + 0.03 / columns)))
  }

  async function apply() {
    factor = fits(kind) ? await textFactor(kind === 'column' ? 2 : 1) : kind
    if (!on) return
    r().getTextBox = box
    r().fitText = fits(kind)
    await r().setZoomMode(factor)
    if (fits(kind)) r().alignText()
    changed()
  }
  const zoom = {
    get on() { return on },
    get factor() { return factor },
    get kind() { return kind },
    async enable(value) {
      if (value === on) return
      on = value
      if (on) return apply()
      r().fitText = false
      await r().setZoomMode(null)
      changed()
    },
    /** 'text', 'column', or a number (1 = the page fills the screen width). */
    async set(value, at) {
      kind = fits(value) ? value : Math.max(ZOOMS[0], Math.min(ZOOMS.at(-1), value))
      saveZoom(id, kind)
      if (fits(kind) || !at) return apply()
      factor = kind
      r().fitText = false
      r().zoomTo(factor, at)
      changed()
    },
    step(dir) {
      const next = dir > 0 ? ZOOMS.find(z => z > factor * 1.02) : ZOOMS.findLast(z => z < factor * 0.98)
      if (next) zoom.set(next)
    },
    /** Pinch (touch) and Ctrl+wheel (PC). `frame`: the page's iframe, or null for the view itself. */
    watch(target, frame) {
      const at = points => {
        const o = frame?.getBoundingClientRect(), k = o && frame.clientWidth ? o.width / frame.clientWidth : 1
        const x = points.reduce((n, p) => n + p.clientX, 0) / points.length
        const y = points.reduce((n, p) => n + p.clientY, 0) / points.length
        return { x: (o?.left ?? 0) + x * k, y: (o?.top ?? 0) + y * k }
      }
      const spread = ([a, b]) => Math.hypot(a.screenX - b.screenX, a.screenY - b.screenY)
      target.addEventListener('touchstart', e => {
        if (!on || e.touches.length !== 2) return
        const t = [...e.touches]
        pinching = { start: spread(t) || 1, at: at(t), ratio: 1 }
      }, { passive: true })
      target.addEventListener('touchmove', e => {
        if (!pinching || e.touches.length !== 2) return
        e.preventDefault()
        const lo = ZOOMS[0] / factor, hi = ZOOMS.at(-1) / factor
        pinching.ratio = Math.max(lo, Math.min(hi, spread([...e.touches]) / pinching.start))
        // E Ink can't keep up with a live preview: just show the result at the end
        if (!document.documentElement.classList.contains('eink')) r().pinch(pinching.ratio, pinching.at)
      }, { passive: false })
      const end = () => {
        if (!pinching) return
        const { ratio, at } = pinching
        pinching = null
        r().pinch(null)
        if (Math.abs(ratio - 1) > 0.03) zoom.set(factor * ratio, at)
      }
      target.addEventListener('touchend', end)
      target.addEventListener('touchcancel', end)
      target.addEventListener('wheel', e => {
        if (!on || !e.ctrlKey) return
        e.preventDefault()
        zoom.set(factor * Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) / 300), at([e]))
      }, { passive: false })
    },
  }
  return zoom
}

const EINK = {
  light: { bg: '#ffffff', fg: '#000000', link: '#000000' },
  dark: { bg: '#000000', fg: '#ffffff', link: '#ffffff' },
}

const bookCSS = ({ theme, fontSize, font, lineHeight, justify, einkActive }) => {
  const p = einkActive
    ? EINK[theme === 'dark' || theme === 'night' ? 'dark' : 'light']
    : PALETTES[theme] ?? PALETTES.light
  const family = FONTS[font]
  return `
    html { color-scheme: ${theme === 'dark' || theme === 'night' ? 'dark' : 'light'}; }
    html, body { background: ${p.bg} !important; color: ${p.fg} !important; }
    html { font-size: ${fontSize}% !important; }
    body * { color: inherit !important; background-color: transparent !important; border-color: currentColor; }
    a:any-link { color: ${p.link} !important; }
    ${family ? `body, body p, body div, body span, body li, body td, body blockquote, body h1, body h2, body h3, body h4 { font-family: ${family} !important; }` : ''}
    p, li, blockquote, dd, div { line-height: ${lineHeight} !important; }
    p { text-align: ${justify ? 'justify' : 'start'}; hyphens: ${justify ? 'auto' : 'manual'}; -webkit-hyphens: ${justify ? 'auto' : 'manual'}; }
    pre { white-space: pre-wrap !important; }
    b[data-bl] { font-weight: 700 !important; font-style: inherit; }
    h1 b[data-bl], h2 b[data-bl], h3 b[data-bl], strong b[data-bl], b b[data-bl] { font-weight: 900 !important; }
    img, svg, video { max-width: 100%; }
    ${!einkActive && theme === 'dark' ? 'img { filter: brightness(.88); }' : ''}
    ${!einkActive && theme === 'night' ? 'img { filter: brightness(.6) sepia(.4); }' : ''}
    ${einkActive ? 'a:any-link { text-decoration: underline !important; } * { text-shadow: none !important; }' : ''}
  `
}

const fmtLang = x => !x ? '' : typeof x === 'string' ? x : Object.values(x)[0] ?? ''
const fmtAuthor = a => Array.isArray(a)
  ? a.map(fmtAuthor).filter(Boolean).join(', ')
  : typeof a === 'string' ? a : fmtLang(a?.name)

export default {
  id: 'ebook',
  label: 'Book',
  extensions: EXT,

  detect(file, head) {
    if (EXT.includes(extOf(file.name))) return true
    if (startsWith(head, '%PDF-')) return true
    if (startsWith(head, 'BOOKMOBI', 60)) return true            // MOBI / AZW / AZW3
    if (startsWith(head, 'PK\x03\x04') && !/\.(zip|docx|xlsx)$/i.test(file.name)) return true // EPUB/CBZ
    return false
  },

  formatLabel(file) {
    const e = extOf(file.name)
    return e ? e.replace('.zip', '') : 'book'
  },

  async open([file], { container, settings, position, onRelocate }) {
    await import('../../vendor/foliate-js/view.js')
    const view = document.createElement('foliate-view')
    container.append(view)
    await view.open(file)

    const { book } = view
    const fixed = view.isFixedLayout
    const overscroll = createOverscroll(view)
    overscroll.watch(view)
    const zoom = fixed ? createZoom(view, file, container) : null
    zoom?.watch(view, null)
    let zoomReady = Promise.resolve()
    const isPDF = /\.pdf$/i.test(file.name) || book.metadata?.format === 'pdf'

    // load errors inside books (missing images etc.) shouldn't kill the reader
    book.transformTarget?.addEventListener('data', ({ detail }) => {
      detail.data = Promise.resolve(detail.data).catch(() => '')
    })

    const filterClasses = ['pdf-dark', 'pdf-sepia', 'pdf-night']
    const session = {
      title: fmtLang(book.metadata?.title) || file.name.replace(/\.[^.]+$/, ''),
      author: fmtAuthor(book.metadata?.author),
      cover: null,
      toc: book.toc?.length ? book.toc : null,
      capabilities: fixed ? ['pageView'] : ['fontSize', 'typography', 'flow'],
      zoom,
      _href: null,
      prev: () => view.prev(),
      next: () => view.next(),
      goTo: href => view.goTo(href).catch(e => console.warn(e)),
      goToFraction: f => view.goToFraction(f),
      // Up/Down keys: a few lines in scroll mode (continuing into the next/previous
      // chapter at the ends), a page in page mode
      lineScroll(dir) {
        const r = view.renderer
        if (zoom?.on) {
          const before = r.scrollTop
          r.scrollBy({ top: dir * r.clientHeight * 0.15, behavior: 'instant' })
          return r.scrollTop === before ? session.screenStep(dir) : undefined
        }
        if (!r.scrolled) return dir > 0 ? view.next() : view.prev()
        const step = Math.max(60, r.size * 0.15)
        return dir > 0 ? view.next(step) : view.prev(step)
      },
      // zoom mode: on by one screen (down, then the next column, then the next page)
      screenStep(dir) {
        const r = view.renderer
        if (zoom?.on) {
          if (r.screenStep(dir)) return
          r.openAtEnd = dir < 0
        }
        return dir > 0 ? view.next() : view.prev()
      },
      pageCount: fixed ? book.sections.length : 0,
      goToPage: n => view.goTo(Math.max(1, Math.min(book.sections.length, n)) - 1),
      async goToPosition(pos) {
        if (pos?.cfi) { try { await view.goTo(pos.cfi); return } catch { /* fall back */ } }
        if (pos?.fraction != null) await view.goToFraction(pos.fraction)
      },
      samePosition: (a, b) => !!a?.cfi && a.cfi === b?.cfi,
      currentHref: () => session._href,
      getSelectionText() {
        for (const { doc } of view.renderer.getContents?.() ?? []) {
          const t = doc?.getSelection?.()?.toString()
          if (t?.trim()) return t
        }
        return ''
      },
      applySettings(s) {
        session._bionic = !fixed && !!s.bionic
        session._bionicStrength = s.bionicStrength || 'normal'
        const here = session._cfi
        let reflowed = false
        for (const { doc } of view.renderer.getContents?.() ?? [])
          if (doc && bionic.sync(doc, session._bionic, session._bionicStrength)) reflowed = true
        view.renderer.setStyles?.(bookCSS(s))
        if (zoom) zoomReady = zoom.enable(s.pageView === 'zoom').catch(e => console.warn(e))
        // the text got wider/narrower: go back to the same spot
        if (reflowed && here) setTimeout(() => { if (view.isConnected) view.goTo(here).catch(() => {}) }, 150)
        if (!fixed) {
          view.renderer.setAttribute('flow', s.flow)
          view.renderer.setAttribute('max-inline-size', WIDTHS[s.width] ?? WIDTHS.normal)
          view.renderer.setAttribute('gap', s.width === 'wide' ? '4%' : '6%')
        }
        container.classList.remove(...filterClasses)
        // E Ink: no sepia/amber tints on PDFs, just plain or inverted
        const pdfTheme = s.einkActive ? (s.theme === 'dark' || s.theme === 'night' ? 'dark' : 'light') : s.theme
        if (fixed && isPDF && pdfTheme !== 'light') container.classList.add(`pdf-${pdfTheme}`)
      },
      destroy() {
        view.close?.()
        try { book.destroy?.() } catch { /* already closed */ } // stops PDF background rendering
        view.remove()
        container.classList.remove(...filterClasses)
      },
    }

    // the cover is only needed the first time (library thumbnail): fetch it lazily,
    // because for PDFs it means rendering page 1 (~0.5 s for scans)
    session.getCover = async () => { try { return await book.getCover?.() ?? null } catch { return null } }

    const total = book.sections?.length ?? 0
    view.addEventListener('relocate', ({ detail }) => {
      const { fraction = 0, tocItem, section, cfi, range } = detail
      session._href = tocItem?.href ?? null
      session._cfi = cfi ?? null
      const label = fixed && section ? `${section.current + 1} / ${total}` : `${Math.round(fraction * 100)}%`
      let snippet = ''
      try { snippet = range?.toString().replace(/\s+/g, ' ').trim().slice(0, 90) ?? '' } catch { /* detached */ }
      onRelocate({
        fraction, label, snippet,
        chapter: tocItem?.label?.trim() ?? '',
        position: { cfi, fraction },
      })
    })

    // keyboard + tap zones inside the book's iframes
    view.addEventListener('load', ({ detail: { doc } }) => {
      // runs before the chapter is laid out, so no reflow
      if (session._bionic) bionic.sync(doc, true, session._bionicStrength)
      doc.addEventListener('keydown', e => {
        if (NAV_KEYS.has(e.key) && !e.target.closest?.('input, textarea, select, [contenteditable]')) e.preventDefault()
        container.dispatchEvent(new KeyboardEvent('keydown', { key: e.key, bubbles: true }))
      })
      overscroll.watch(doc)
      if (zoom) {
        zoom.watch(doc, doc.defaultView?.frameElement)
        // fingers pan the page; pinching is handled above, not by the browser
        doc.documentElement.style.touchAction = 'pan-x pan-y'
      }
      doc.addEventListener('click', e => {
        if (e.defaultPrevented || e.target.closest?.('a')) return
        if (!doc.getSelection()?.isCollapsed) return
        const frame = doc.defaultView?.frameElement
        if (!frame) return
        const r = frame.getBoundingClientRect()
        const scale = frame.clientWidth ? r.width / frame.clientWidth : 1
        const x = r.left + e.clientX * scale
        container.dispatchEvent(new CustomEvent('stage-tap', { bubbles: true, detail: { x } }))
      })
    })

    session.applySettings(settings)
    await zoomReady
    await view.init({ lastLocation: position?.cfi ?? null })
    // CFI restore can fail for odd files — fall back to the saved fraction
    if (position?.fraction && !view.lastLocation) await view.goToFraction(position.fraction)
    return session
  },
}
