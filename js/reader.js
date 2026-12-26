// Reader screen: opens a book with its format handler, navigation, contents,
// bookmarks, progress saving.
import { getHandler } from './formats/index.js'
import * as lib from './library.js'
import * as S from './settings.js'
import * as notes from './notes.js'
import { el } from './util.js'
import { icon, toast, showMenu, promptDialog } from './ui.js'
import * as sync from './cloud/sync.js'
import * as drive from './cloud/drive.js'

const $ = s => document.querySelector(s)

let current = null // { id, handler, session, saveTimer, info, bookmarks }
let onClosed = () => {}

export const isOpen = () => !!current?.session
export const session = () => current?.session

// ---------------- open / close ----------------
// ---------------- automatic fullscreen ----------------
// Hides the browser's / Android app's top bar (white, bright at night) while reading.
// Browsers only allow it right after a tap or key press: on opening a book, and again
// on the next tap if the system left fullscreen (e.g. after switching apps).
let autoFs = false   // we entered fullscreen ourselves (so we also leave it)
function enterReadingFullscreen() {
  if (!S.settings.autoFullscreen || !document.fullscreenEnabled || document.fullscreenElement) return
  document.documentElement.requestFullscreen?.({ navigationUI: 'hide' })
    .then(() => { autoFs = true }).catch(() => {})
}
function leaveReadingFullscreen() {
  if (autoFs && document.fullscreenElement) document.exitFullscreen().catch(() => {})
  autoFs = false
}
/** The setting was switched (a tap, so fullscreen is allowed now). */
export function autoFullscreenChanged() {
  if (!current) return
  if (S.settings.autoFullscreen) enterReadingFullscreen()
  else leaveReadingFullscreen()
}

export async function openBook(id) {
  enterReadingFullscreen()   // first: still inside the tap that opened the book
  let book = await lib.getBook(id)
  if (!book) { toast('That book is no longer in the library'); onClosed(); return }
  const handler = getHandler(book.handler)

  if (current) closeReader({ silent: true })
  showScreen('reader')
  if (history.state?.screen !== 'reader') history.pushState({ screen: 'reader' }, '')

  const stage = $('#stage')
  const loading = el('div', { class: 'loading' }, 'Opening…')
  stage.replaceChildren(loading)
  $('#book-title').textContent = book.title
  $('#book-sub').textContent = ''
  $('#progress-label').textContent = ''
  $('#progress').value = book.progress || 0

  const state = { id, handler, session: null, saveTimer: null, info: null, bookmarks: book.bookmarks ?? [],
    saved: book.position ?? null }
  current = state
  try {
    if (book.local === false) {
      // stored in the cloud only: download it first (this click may renew sign-in)
      if (!drive.hasToken()) await sync.reconnect()
      await sync.ensureLocal(id, p => { loading.textContent = `Downloading from Google Drive… ${Math.round(p * 100)}%` })
      book = await lib.getBook(id)
      dispatchEvent(new CustomEvent('library-synced'))
    }
    const files = await lib.getFiles(id)
    if (!files) throw new Error('The file is missing on this device')
    if (current !== state) return
    loading.textContent = 'Opening…'
    const session = await handler.open(files, {
      container: stage,
      settings: S.effective(),
      position: book.position,
      onRelocate: info => onRelocate(state, info),
    })
    if (current !== state) { session.destroy(); return } // navigated away meanwhile
    state.session = session
    stage.querySelector(':scope > .loading')?.remove()
    $('#book-title').textContent = session.title
    document.title = session.title
    buildToc(session, book.cover)
    renderBookmarks()
    updateBookmarkButton()
    updateZoomBar()
    document.dispatchEvent(new CustomEvent('reader-session'))
    S.setReading(true)
    notes.setBook({
      id, title: session.title,
      getContext: () => ({
        label: state.info?.label, chapter: state.info?.chapter,
        position: state.info?.position ?? null,
        selection: session.getSelectionText?.() ?? '',
      }),
      goTo: position => session.goToPosition?.(position),
    })
    if (book.needsMeta) {
      // first open only: extract the cover (for PDFs this renders page 1) after the
      // book is already on screen, so it never delays reading
      const cover = await lib.makeThumbnail(session.cover ?? await session.getCover?.().catch(() => null))
      await lib.touchBook(id, { needsMeta: false })
      await lib.updateBook(id, { title: session.title, author: session.author || '', cover })
      if (current === state) setTocCover(cover)
    }
    await lib.touchBook(id, { openedAt: Date.now() })
  } catch (err) {
    console.error(err)
    toast(`Couldn't open this file: ${err.message || err}`, 5000)
    closeReader()
  }
}

export function closeReader({ silent = false } = {}) {
  if (!current) return
  const { session, saveTimer } = current
  clearTimeout(saveTimer)
  savePosition(current)
  try { session?.destroy() } catch (e) { console.warn(e) }
  current = null
  updateZoomBar()
  S.setReading(false)
  notes.setBook(null)
  closePanels()
  $('#reader').classList.remove('immersive')
  $('#stage').replaceChildren()
  $('#stage').className = 'stage'
  document.title = 'barbLib'
  if (!silent) { leaveReadingFullscreen(); showScreen('library'); onClosed() }
}

function showScreen(name) {
  $('#library').hidden = name !== 'library'
  $('#reader').hidden = name !== 'reader'
}

function onRelocate(state, info) {
  if (current !== state) return
  state.info = info
  $('#progress').value = info.fraction
  $('#progress-label').textContent = info.label
  $('#book-sub').textContent = info.chapter || state.session?.author || ''
  highlightToc()
  updateBookmarkButton()
  clearTimeout(state.saveTimer)
  state.saveTimer = setTimeout(() => savePosition(state), 400)
}

/**
 * Same spot? Opening a book reports the position it opened at. Saving that again
 * would stamp it as a new change, and an old position on this device would then
 * win the next sync over newer reading elsewhere. So only real moves are saved.
 */
function samePlace(session, a, b) {
  if (!a || !b) return false
  if (a.cfi || b.cfi) return a.cfi === b.cfi
  if (session?.samePosition?.(a, b)) return true
  return JSON.stringify(a) === JSON.stringify(b)
}

// ---------------- zoom mode ----------------
const zoomed = () => !!current?.session?.zoom?.on

function updateZoomBar() {
  const { session } = current ?? {}
  const zoom = session?.zoom
  $('#reader').classList.toggle('zoomed', !!zoom?.on)
  $('#zoom-btn').hidden = !zoom || zoom.on
  $('#zoom-controls').hidden = !zoom?.on
  if (zoom?.on) $('#zoom-level').textContent = `${Math.round(zoom.factor * 100)}%`
  const label = $('#progress-label')
  label.disabled = !session?.pageCount
  label.title = session?.pageCount ? 'Go to page…' : ''
}

async function askPage() {
  const s = current?.session
  if (!s?.pageCount) return
  const n = parseInt(await promptDialog({ title: `Go to page (1–${s.pageCount})`, okLabel: 'Go' }), 10)
  if (n && current?.session === s) s.goToPage(n)
}

function zoomMenu() {
  const { zoom } = current.session
  const tick = on => on ? 'check' : null
  const near = z => typeof zoom.kind === 'number' && Math.abs(zoom.factor - z) < 0.01
  showMenu([
    { label: 'Text width', icon: tick(zoom.kind === 'text') ?? 'textWidth', onclick: () => zoom.set('text') },
    { label: 'Column width (2 columns)', icon: tick(zoom.kind === 'column') ?? 'columns', onclick: () => zoom.set('column') },
    { label: 'Page width', icon: tick(near(1)) ?? 'page', onclick: () => zoom.set(1) },
    ...[1.5, 2, 3].map(z => ({ label: `${z * 100}%`, icon: tick(near(z)) ?? 'zoom', onclick: () => zoom.set(z) })),
    { label: 'Leave zoom mode', icon: 'close', onclick: () => S.set('pageView', 'fit') },
  ], $('#zoom-level'))
}

function savePosition(state) {
  const { info } = state
  if (!info?.position || samePlace(state.session, state.saved, info.position)) return
  state.saved = info.position
  lib.updateBook(state.id, { position: info.position, progress: info.fraction })
}

/** The open book's position was changed elsewhere (sync history): go there. */
export function moveTo(id, position) {
  if (current?.id !== id || !current.session || !position) return
  clearTimeout(current.saveTimer)
  current.saved = position
  current.session.goToPosition?.(position)
}

// ---------------- bookmarks ----------------
const currentBookmark = () => {
  const { session, info, bookmarks } = current ?? {}
  if (!session || !info) return null
  return bookmarks.find(b => session.samePosition?.(b.position, info.position)) ?? null
}

function updateBookmarkButton() {
  const on = !!currentBookmark()
  const btn = $('#bookmark-btn')
  btn.classList.toggle('on', on)
  btn.title = on ? 'Remove bookmark (B)' : 'Bookmark this page (B)'
  btn.setAttribute('aria-pressed', on)
}

export async function toggleBookmark() {
  if (!current?.info) return
  const existing = currentBookmark()
  if (existing) {
    current.bookmarks = current.bookmarks.filter(b => b.id !== existing.id)
    toast('Bookmark removed', 1500)
  } else {
    const { info } = current
    current.bookmarks = [...current.bookmarks, {
      id: lib.newId(), position: info.position, fraction: info.fraction,
      label: info.label, chapter: info.chapter || '', snippet: info.snippet || '', createdAt: Date.now(),
    }].sort((a, b) => a.fraction - b.fraction)
    toast('Bookmarked', 1500)
  }
  await lib.updateBook(current.id, { bookmarks: current.bookmarks })
  updateBookmarkButton()
  renderBookmarks()
}

async function deleteBookmark(id) {
  current.bookmarks = current.bookmarks.filter(b => b.id !== id)
  await lib.updateBook(current.id, { bookmarks: current.bookmarks })
  updateBookmarkButton()
  renderBookmarks()
}

const dateFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

function renderBookmarks() {
  const list = $('#bookmarks')
  const bms = current?.bookmarks ?? []
  $('#tab-bookmarks .count').textContent = bms.length ? bms.length : ''
  if (!bms.length) {
    list.replaceChildren(el('div', { class: 'empty-toc' },
      'No bookmarks yet. Tap ', icon('bookmark'), ' in the top bar or press B to bookmark a page.'))
    return
  }
  list.replaceChildren(el('ul', {}, bms.map(b => el('li', { class: 'bm' },
    el('button', { class: 'bm-main', onclick: () => { current.session.goToPosition(b.position); closePanels() } },
      el('div', { class: 'bm-title' }, [b.chapter, b.label].filter(Boolean).join(' · ') || 'Bookmark'),
      b.snippet ? el('div', { class: 'bm-snippet' }, `${b.snippet}…`) : null,
      el('div', { class: 'bm-date' }, dateFmt.format(b.createdAt))),
    el('button', { class: 'icon-btn sm', title: 'Delete bookmark', 'aria-label': 'Delete bookmark',
      onclick: () => deleteBookmark(b.id) }, icon('close'))))))
}

// ---------------- contents ----------------
let tocCoverUrl = null
function setTocCover(blob) {
  const img = $('#toc-cover')
  if (tocCoverUrl) URL.revokeObjectURL(tocCoverUrl)
  tocCoverUrl = null
  if (blob instanceof Blob && !/svg/.test(blob.type)) {
    tocCoverUrl = URL.createObjectURL(blob)
    img.src = tocCoverUrl
    img.hidden = false
  } else img.hidden = true
}

function buildToc(session, savedCover) {
  $('#toc-title').textContent = session.title
  $('#toc-author').textContent = session.author || ''
  // the library already keeps a small cover thumbnail: no need to extract it again
  setTocCover(savedCover ?? session.cover)

  const build = items => el('ul', {}, items.map(item => el('li', {},
    el('button', { dataset: { href: String(item.href) }, onclick: () => {
      session.goTo(item.href); closePanels()
    } }, (item.label || '').trim() || '—'),
    item.subitems?.length ? build(item.subitems) : null)))
  $('#toc').replaceChildren(session.toc ? build(session.toc) : el('div', { class: 'empty-toc' }, 'This file has no table of contents.'))
  showTab(session.toc ? 'toc' : 'bookmarks')
}

function highlightToc() {
  const href = current?.session?.currentHref?.()
  for (const b of document.querySelectorAll('#toc button.current')) b.classList.remove('current')
  if (href === null || href === undefined) return
  document.querySelector(`#toc button[data-href="${CSS.escape(String(href))}"]`)?.classList.add('current')
}

function showTab(name) {
  for (const t of document.querySelectorAll('.drawer-tabs button')) t.classList.toggle('on', t.dataset.tab === name)
  $('#toc').hidden = name !== 'toc'
  $('#bookmarks').hidden = name !== 'bookmarks'
}

// ---------------- panels ----------------
export function closePanels() {
  $('#toc-panel').classList.remove('show')
  $('#settings-panel').classList.remove('show')
  $('#sync-panel')?.classList.remove('show')
  $('#scrim').classList.remove('show')
}
export function togglePanel(id, tab) {
  const p = $(id), open = !p.classList.contains('show') || (tab && !$(`.drawer-tabs [data-tab=${tab}]`).classList.contains('on'))
  closePanels()
  if (!open) return
  if (tab) showTab(tab)
  p.classList.add('show')
  $('#scrim').classList.add('show')
  if (id === '#toc-panel') $('#toc button.current')?.scrollIntoView({ block: 'center' })
}

// ---------------- setup ----------------
export function initReader({ onClose }) {
  onClosed = onClose
  $('#back-btn').onclick = () => history.state?.screen === 'reader' ? history.back() : closeReader()
  window.addEventListener('popstate', () => { if (current) closeReader() })

  $('#toc-btn').onclick = () => togglePanel('#toc-panel')
  $('#bookmark-btn').onclick = toggleBookmark
  $('#scrim').onclick = closePanels
  $('#prev-btn').onclick = () => current?.session?.prev()
  $('#next-btn').onclick = () => current?.session?.next()
  $('#zoom-btn').onclick = () => S.set('pageView', 'zoom')
  $('#zoom-out').onclick = () => current?.session?.zoom?.step(-1)
  $('#zoom-in').onclick = () => current?.session?.zoom?.step(1)
  $('#zoom-level').onclick = zoomMenu
  $('#progress-label').onclick = askPage
  $('#stage').addEventListener('zoom-change', updateZoomBar)
  for (const t of document.querySelectorAll('.drawer-tabs button')) t.onclick = () => showTab(t.dataset.tab)

  const slider = $('#progress')
  slider.oninput = () => { $('#progress-label').textContent = `${Math.round(slider.value * 100)}%` }
  slider.onchange = () => current?.session?.goToFraction(parseFloat(slider.value))

  // tap zones: left third = back, right third = forward, middle = hide/show bars
  const stage = $('#stage')
  const onTap = x => {
    const r = stage.getBoundingClientRect()
    const rel = (x - r.left) / r.width
    const side = S.einkActive() ? 0.4 : 0.3   // E Ink: bigger page-turn areas
    if (zoomed()) {
      // zoom mode: the edges move on by one screen, only the buttons skip to a page
      if (rel < side) current.session.screenStep(-1)
      else if (rel > 1 - side) current.session.screenStep(1)
      else $('#reader').classList.toggle('immersive')
      return
    }
    if (rel < side) current?.session?.prev()
    else if (rel > 1 - side) current?.session?.next()
    else $('#reader').classList.toggle('immersive')
  }
  stage.addEventListener('stage-tap', e => onTap(e.detail.x))
  stage.addEventListener('click', e => { if (e.target.closest('.img-view')) onTap(e.clientX) })
  stage.addEventListener('toast', e => toast(e.detail))

  // back into fullscreen on the next tap if the system dropped it (app switch, rotation…)
  const refullscreen = () => { if (current) enterReadingFullscreen() }
  $('#reader').addEventListener('pointerup', refullscreen)
  stage.addEventListener('stage-tap', refullscreen)

  S.onChange(s => current?.session?.applySettings(s))

  document.addEventListener('keydown', e => {
    if (!current?.session) return
    if (e.target.matches?.('input, textarea, select, [contenteditable]')) return
    if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return
    switch (e.key) {
      case 'ArrowLeft': current.session.prev(); break
      case 'ArrowRight': current.session.next(); break
      case 'PageUp': (current.session.screenStep ?? (() => current.session.prev()))(-1); break
      case 'PageDown': case ' ': (current.session.screenStep ?? (() => current.session.next()))(1); break
      case 'z': if (!current.session.zoom) return; S.set('pageView', zoomed() ? 'fit' : 'zoom'); break
      case '+': case '=': if (!zoomed()) return; current.session.zoom.step(1); break
      case '-': if (!zoomed()) return; current.session.zoom.step(-1); break
      case 'ArrowDown': (current.session.lineScroll ?? (d => current.session.next()))(1); break
      case 'ArrowUp': (current.session.lineScroll ?? (d => current.session.prev()))(-1); break
      case 'Escape':
        if (document.querySelector('.drawer.show, .popover.show')) closePanels()
        else $('#back-btn').click()
        break
      case 't': togglePanel('#toc-panel', 'toc'); break
      case 'b': toggleBookmark(); break
      default: return
    }
    e.preventDefault()
  })
}
