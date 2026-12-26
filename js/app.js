import { handlers, allExtensions } from './formats/index.js'
import * as S from './settings.js'
import * as shelf from './shelf.js'
import * as reader from './reader.js'
import * as notes from './notes.js'
import { toast, confirmDialog } from './ui.js'
import * as sync from './cloud/sync.js'
import * as drive from './cloud/drive.js'
import { VERSION } from './version.js'
import { el } from './util.js'
import { currentSide } from './cloud/history.js'
import { listFolders } from './library.js'
import * as exporter from './export.js'

const $ = s => document.querySelector(s)

// ---------------- settings panel ----------------
function syncPanel() {
  const s = S.effective()
  const caps = reader.session()?.capabilities ?? []
  for (const row of document.querySelectorAll('#settings-panel [data-needs]'))
    row.hidden = !caps.includes(row.dataset.needs)
  $('#text-section').hidden = !['fontSize', 'typography', 'flow', 'pageView', 'fit'].some(c => caps.includes(c))
  for (const seg of document.querySelectorAll('#settings-panel .seg[data-setting]'))
    for (const b of seg.children) b.classList.toggle('on', String(s[seg.dataset.setting]) === b.dataset.value)
  $('#font-size-val').textContent = `${s.fontSize}%`
  $('#warmth-row').hidden = s.einkActive
  $('#dim-row').hidden = s.einkActive
  $('#eink-hint').textContent = s.einkActive
    ? 'On: no animations, crisp black and white, bigger tap areas. Use the device\'s own front light.'
    : s.eink === 'auto'
      ? (S.einkAutoDetected() ? 'E Ink screen detected.' : 'No E Ink screen detected on this device.')
      : 'Off.'
  $('#warmth').value = s.warmth
  $('#warmth-val').textContent = s.warmth ? `${s.warmth}%` : 'Off'
  $('#dim').value = s.dim
  $('#dim-val').textContent = s.dim ? `${s.dim}%` : 'Off'
  $('#line-height').value = s.lineHeight
  $('#line-height-val').textContent = s.lineHeight.toFixed(1)
  $('#justify').checked = s.justify
  $('#bionic').checked = s.bionic
  $('#bionic-strength').style.display = s.bionic ? '' : 'none'
  $('#wake-lock').checked = s.wakeLock
  $('#wake-row').hidden = !S.wakeLockSupported
  $('#auto-fullscreen').checked = s.autoFullscreen
  $('#autofs-row').hidden = !document.fullscreenEnabled
  $('#sched-on').checked = s.schedule.on
  $('#sched-from').value = s.schedule.from
  $('#sched-to').value = s.schedule.to
  $('#sched-times').classList.toggle('disabled', !s.schedule.on)
  $('#profile-name').textContent = s.mode === 'bedtime' ? 'Bedtime' : 'Day'
  for (const b of document.querySelectorAll('[data-action=mode]')) {
    b.classList.toggle('on', s.mode === 'bedtime')
    b.title = s.mode === 'bedtime' ? 'Bedtime mode is on. Switch to day' : 'Switch to bedtime mode'
  }
}

function bindPanel() {
  const panel = $('#settings-panel')
  panel.addEventListener('click', e => {
    const b = e.target.closest('.seg[data-setting] button')
    if (!b) return
    const key = b.parentElement.dataset.setting
    const v = b.dataset.value
    if (key === 'mode') { if (S.settings.mode !== v) S.toggleMode() }
    else S.set(key, v)
  })
  for (const b of panel.querySelectorAll('[data-step]'))
    b.onclick = () => S.set('fontSize', Math.max(60, Math.min(250, S.settings.fontSize + Number(b.dataset.step))))
  $('#warmth').oninput = e => S.set('warmth', Number(e.target.value))
  $('#dim').oninput = e => S.set('dim', Number(e.target.value))
  $('#line-height').oninput = e => S.set('lineHeight', Number(e.target.value))
  $('#justify').onchange = e => S.set('justify', e.target.checked)
  $('#bionic').onchange = e => S.set('bionic', e.target.checked)
  $('#wake-lock').onchange = e => S.set('wakeLock', e.target.checked)
  $('#auto-fullscreen').onchange = e => {
    S.set('autoFullscreen', e.target.checked)
    reader.autoFullscreenChanged()   // takes effect right away when a book is open
  }
  $('#sched-on').onchange = e => { S.set('schedule.on', e.target.checked); S.resetSchedule() }
  $('#sched-from').onchange = e => { S.set('schedule.from', e.target.value); S.resetSchedule() }
  $('#sched-to').onchange = e => { S.set('schedule.to', e.target.value); S.resetSchedule() }
  $('#fullscreen-btn').onclick = toggleFullscreen
  $('#fullscreen-btn').hidden = !document.fullscreenEnabled
  panel.addEventListener('keydown', e => e.stopPropagation())

  for (const b of document.querySelectorAll('[data-action=settings]')) b.onclick = () => { syncPanel(); reader.togglePanel('#settings-panel') }
  for (const b of document.querySelectorAll('[data-action=mode]')) b.onclick = () => {
    S.toggleMode()
    toast(S.settings.mode === 'bedtime' ? 'Bedtime mode: warm, dim, low contrast' : 'Day mode', 1800)
  }
  for (const b of document.querySelectorAll('[data-action=notes]')) b.onclick = () => notes.toggleNotes()

  S.onChange(syncPanel)
  document.addEventListener('reader-session', syncPanel)
}

// ---------------- cloud ----------------
const ago = t => {
  if (!t) return 'never'
  const s = Math.round((Date.now() - t) / 1000)
  return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : new Date(t).toLocaleString()
}

function renderCloud(status = sync.getStatus(), state = sync.getState()) {
  const configured = drive.isConfigured()
  const connected = !!state?.connected
  const chip = $('#cloud-chip')
  chip.dataset.phase = status.phase
  const titles = {
    off: 'Cloud sync is off. Open settings to connect Google Drive',
    idle: `Synced with ${state?.email || 'Google Drive'} · ${ago(state?.lastSync)}`,
    syncing: status.detail || 'Syncing…',
    auth: 'Google sign-in expired. Tap to reconnect',
    offline: status.detail,
    error: `Sync problem: ${status.detail}. Tap to retry`,
  }
  chip.title = ['idle', 'syncing', 'offline', 'error'].includes(status.phase)
    ? `${titles[status.phase]}\nClick for sync history` : titles[status.phase] ?? ''
  // make the next step obvious: a labelled button until connected / when sign-in expired
  const label = status.phase === 'off' && configured ? 'Connect' : status.phase === 'auth' ? 'Reconnect' : ''
  chip.classList.toggle('labeled', !!label)
  const chipLabel = chip.querySelector('.chip-label')
  if (chipLabel) chipLabel.textContent = label
  if (label === 'Connect') chip.title = 'Connect Google Drive to sync your library between devices'
  // cloud first in settings until connected
  const panel = $('#settings-panel'), section = $('#cloud-section')
  if (!connected && panel.firstElementChild !== section) panel.prepend(section)
  else if (connected && panel.firstElementChild === section) panel.querySelector('.about').before(section)

  $('#cloud-setup').hidden = configured
  $('#cloud-connect').hidden = !configured || connected
  $('#cloud-sync').hidden = !connected
  $('#cloud-disconnect').hidden = !connected
  $('#cloud-status').textContent = !configured
    ? 'Not set up yet. barbLib needs a Google client ID once.'
    : !connected ? 'Keep your books, positions, bookmarks and notes in your own Google Drive, and read on any device.'
    : `${titles[status.phase]}`
  $('#sync-panel-status').textContent = titles[status.phase] ?? ''
  $('#sync-panel-now').disabled = status.phase === 'syncing'
}

// ---------------- sync history ----------------
const GROUP_NAMES = { positionAt: 'Reading position', bookmarksAt: 'Bookmarks', notesAt: 'Notes', metaAt: 'Title & folder' }
const timeFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const shortTime = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const snip = (t, n = 38) => { t = String(t ?? '').replace(/\s+/g, ' ').trim(); return !t ? 'empty' : t.length > n ? `${t.slice(0, n)}…` : t }

/** One side of an item, in words. */
function describe(item, v, folders) {
  if (item.kind === 'book') return v ? 'In library' : 'Deleted'
  if (item.kind === 'folder') return v ? `"${v.name}"` : 'Deleted'
  if (item.kind === 'general') return snip(v?.text)
  if (!v) return '—'
  switch (item.group) {
    case 'positionAt': return `${Math.round((v.progress || 0) * 100)}%`
    case 'bookmarksAt': { const n = v.bookmarks?.length ?? 0; return n === 1 ? '1 bookmark' : `${n} bookmarks` }
    case 'notesAt': return snip(v.notes)
    case 'metaAt': {
      const folder = v.folderId ? folders.get(v.folderId)?.name ?? 'a folder' : 'Library'
      return `${snip(v.title, 24)} · in ${folder}`
    }
  }
  return ''
}
const changedAt = (item, v) => {
  const t = item.kind === 'group' ? v?.[item.group] : item.kind === 'general' ? v?.at : item.kind === 'folder' ? v?.at : null
  return t ? shortTime.format(t) : ''
}

let historyBusy = false
async function renderHistory() {
  const box = $('#sync-history')
  if (!box || !$('#sync-panel').classList.contains('show')) return  // drawn when opened
  const [entries, snap] = await Promise.all([sync.getHistory(), sync.snapshot()])
  const folders = new Map((await listFolders()).map(f => [f.id, f]))
  if (!entries.length) {
    box.replaceChildren(el('p', { class: 'muted sync-empty' },
      'Nothing replaced yet. When a sync overwrites a position, bookmarks, notes or a deletion, the version it replaced shows up here.'))
    return
  }
  const choose = async (items, side) => {
    if (historyBusy) return
    historyBusy = true
    try {
      for (const it of items) {
        await sync.restoreItem(it, side)
        if (it.group === 'positionAt') reader.moveTo(it.id, it[side]?.position)
      }
      toast(items.length === 1 ? 'Switched. Syncing…' : `Switched ${items.length} items. Syncing…`, 2500)
    } catch (e) { toast(e.message, 5000) } finally { historyBusy = false; renderHistory() }
  }
  box.replaceChildren(...entries.map(entry => {
    const rows = entry.items.map(item => {
      const cur = currentSide(item, snap)
      const pill = side => el('button', {
        class: `side-pill${cur === side ? ' on' : ''}`,
        title: cur === side ? 'This is what your library shows now' : `Switch to the ${side === 'device' ? "version this device had" : "cloud's version"}`,
        'aria-pressed': cur === side,
        onclick: () => cur !== side && choose([item], side),
      },
      el('span', { class: 'side-name' }, side === 'device' ? 'This device' : 'Cloud'),
      el('span', { class: 'side-val' }, describe(item, item[side], folders)),
      el('span', { class: 'side-time' }, changedAt(item, item[side])))
      return el('li', { class: 'sync-item' },
        el('div', { class: 'sync-item-title' },
          el('b', {}, item.kind === 'folder' ? `Folder ${item.title}` : item.title),
          item.kind === 'group' ? el('span', { class: 'muted' }, ` · ${GROUP_NAMES[item.group]}`) : null,
          item.kind === 'book' ? el('span', { class: 'muted' }, ' · Book deleted on one side') : null),
        el('div', { class: 'sides' }, pill('device'), pill('cloud')))
    })
    const n = entry.items.length
    return el('section', { class: 'sync-entry' },
      el('div', { class: 'sync-entry-head' },
        el('span', {}, timeFmt.format(entry.at), el('span', { class: 'muted' }, ` · ${n} ${n === 1 ? 'change' : 'changes'}`)),
        n > 1 ? el('span', { class: 'sync-all' },
          el('button', { class: 'btn small', title: 'Switch every item of this sync to the version this device had',
            onclick: () => choose(entry.items.filter(i => currentSide(i, snap) !== 'device'), 'device') }, 'All: device'),
          el('button', { class: 'btn small', title: "Switch every item of this sync to the cloud's version",
            onclick: () => choose(entry.items.filter(i => currentSide(i, snap) !== 'cloud'), 'cloud') }, 'All: cloud')) : null),
      el('ul', {}, rows))
  }))
}

function bindCloud() {
  sync.onStatus(renderCloud)
  setInterval(() => renderCloud(), 30_000)
  const run = p => p.catch(e => toast(e.message, 5000))
  $('#cloud-chip').onclick = () => {
    const { phase } = sync.getStatus()
    if (phase === 'off' && drive.isConfigured()) run(sync.connect().then(() => toast('Connected. Your library is syncing.')))
    else if (phase === 'off') { syncPanel(); reader.togglePanel('#settings-panel'); $('#cloud-section').scrollIntoView({ block: 'nearest' }) }
    else if (phase === 'auth') run(sync.reconnect())
    else { reader.togglePanel('#sync-panel'); renderHistory() }
  }
  $('#sync-panel-now').onclick = () => run(drive.hasToken() ? sync.syncNow() : sync.reconnect())
  addEventListener('sync-history', () => renderHistory())
  addEventListener('library-synced', () => renderHistory())
  $('#cloud-connect').onclick = () => run(sync.connect().then(() => toast('Connected. Your library is syncing.')))
  $('#cloud-sync').onclick = () => run(drive.hasToken() ? sync.syncNow() : sync.reconnect())
  $('#cloud-disconnect').onclick = async () => {
    const ok = await confirmDialog({ title: 'Disconnect Google Drive?',
      message: 'This device stops syncing. Nothing is deleted, neither here nor in your Drive.', okLabel: 'Disconnect' })
    if (ok) { await sync.disconnect(); renderCloud() }
  }
  $('#client-id-save').onclick = () => {
    const v = $('#client-id').value.trim()
    if (!/\.apps\.googleusercontent\.com$/.test(v)) { toast('That does not look like a Google client ID'); return }
    try { localStorage.setItem('barblib.clientId', v) } catch { /* ignore */ }
    drive.preload()
    renderCloud()
    toast('Saved. Now tap Connect Google Drive.')
  }
}

// ---------------- export folder ----------------
async function renderExport() {
  $('#export-section').hidden = !exporter.folderSupported
  const dir = await exporter.getFolder()
  $('#export-status').textContent = dir
    ? `Books you export go to “${dir.name}”. Pin it to Quick access in Explorer to find it in every website's upload window.`
    : 'A normal folder for exported books, e.g. a new folder “barbLib” in Documents. Handy for uploading them to websites.'
  $('#export-choose').textContent = dir ? 'Change folder' : 'Choose folder'
  $('#export-all').hidden = $('#export-forget').hidden = !dir
}

function bindExport() {
  $('#export-choose').onclick = () => exporter.chooseFolder().then(renderExport)
    .catch(e => { if (e.name !== 'AbortError') toast(e.message, 5000) })
  $('#export-all').onclick = () => exporter.exportLibrary()
  $('#export-forget').onclick = () => exporter.forgetFolder().then(renderExport)
  for (const b of document.querySelectorAll('[data-action=settings]')) b.addEventListener('click', renderExport)
  renderExport()
}

// ---------------- updates ----------------
// Each release is cached as one complete set by the service worker (sw.js).
// A new release installs in the background and waits; "Update now" lets it take
// over and reloads. Without a click it takes over on the next launch.
let offered = null
const swReg = () => navigator.serviceWorker?.getRegistration() ?? Promise.resolve(null)

/** Which release a (waiting) service worker holds, e.g. "barblib-1.0.4". */
function workerVersion(worker) {
  return new Promise(resolve => {
    const ch = new MessageChannel()
    ch.port1.onmessage = e => resolve(e.data)
    worker.postMessage('version', [ch.port2])
    setTimeout(() => resolve(null), 2000)
  })
}

/** Wait until a newly found worker has finished downloading its release. */
function installed(reg, ms = 60_000) {
  return new Promise(resolve => {
    if (reg.waiting) return resolve(reg.waiting)
    const w = reg.installing
    if (!w) return resolve(null)
    const done = () => resolve(w.state === 'installed' ? w : reg.waiting ?? null)
    w.addEventListener('statechange', () => { if (w.state !== 'installing') done() })
    setTimeout(done, ms)
  })
}

function offer(version) {
  if (offered === version) return
  offered = version
  $('#update-version').textContent = version
  $('#update-bar').hidden = false
}

async function checkForUpdate({ manual = false } = {}) {
  try {
    const res = await fetch(`version.json?t=${Date.now()}`, { cache: 'no-store' })
    const { version } = await res.json()
    if (version && version !== VERSION) {
      if (manual) offered = null
      // start downloading it right away so "Update now" is instant
      const reg = await swReg()
      reg?.update().catch(() => {})
      offer(version)
    } else if (manual) toast(`barbLib ${VERSION} is the latest version`)
  } catch { if (manual) toast("Couldn't check for updates (offline?)") }
}

async function applyUpdate() {
  $('#update-bar').hidden = true
  if (reader.isOpen()) reader.closeReader()          // saves your position first
  toast('Updating barbLib…', 20_000)
  const reg = await swReg()
  if (!reg) return location.reload()
  await reg.update().catch(() => {})
  const waiting = await installed(reg)
  if (!waiting) return location.reload()
  navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true })
  waiting.postMessage('skipWaiting')
  setTimeout(() => location.reload(), 5000) // in case the switch event never arrives
}

/**
 * A downloaded release that IS this page's version takes over right away and the
 * page reloads once, so page, code and cache all come from that one set. (Happens
 * when moving off an older offline cache that served this page from the network.)
 */
function takeOver(worker) {
  let reloaded = false
  try { reloaded = sessionStorage.getItem('barblib.tookOver') === VERSION } catch { /* ignore */ }
  if (!reloaded && !reader.isOpen()) {
    try { sessionStorage.setItem('barblib.tookOver', VERSION) } catch { /* ignore */ }
    navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true })
  }
  worker.postMessage('skipWaiting')
}

async function settleWorkers() {
  const reg = await swReg()
  if (!reg) return
  const handle = async w => {
    if (!w || !navigator.serviceWorker.controller) return
    const v = await workerVersion(w)
    if (v === `barblib-${VERSION}`) takeOver(w)
    else if (v) offer(v.replace('barblib-', ''))
  }
  if (reg.waiting) await handle(reg.waiting)
  else if (reg.installing) installed(reg).then(handle)
  reg.addEventListener('updatefound', async () => handle(await installed(reg)))
}

function bindUpdates() {
  $('#app-version').textContent = VERSION
  $('#check-update').onclick = () => checkForUpdate({ manual: true })
  $('#update-now').onclick = applyUpdate
  $('#update-later').onclick = () => { $('#update-bar').hidden = true }
  setTimeout(checkForUpdate, 5000)
  setInterval(checkForUpdate, 20 * 60_000)
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkForUpdate() })
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen()
  else document.documentElement.requestFullscreen?.().catch(() => {})
}

// ---------------- global keys & drops ----------------
function bindGlobal() {
  document.addEventListener('keydown', e => {
    if (e.target.matches?.('input, textarea, select, [contenteditable]')) return
    if (e.ctrlKey || e.metaKey || e.altKey) return
    if (e.key === 'n') { notes.toggleNotes(); e.preventDefault() }
    else if (e.key === 'f') { toggleFullscreen(); e.preventDefault() }
    else if (e.key === 'Escape' && !reader.isOpen()) reader.closePanels()
  })

  // drag files/folders from the desktop onto the window (not internal moves)
  let depth = 0
  const overlay = $('#drop-overlay')
  const isExternal = e => e.dataTransfer?.types.includes('Files')
  addEventListener('dragenter', e => { if (isExternal(e)) { depth++; overlay.classList.add('show') } })
  addEventListener('dragleave', e => { if (isExternal(e) && --depth <= 0) { depth = 0; overlay.classList.remove('show') } })
  addEventListener('dragover', e => { if (isExternal(e)) e.preventDefault() })
  addEventListener('drop', e => {
    if (!isExternal(e)) return
    e.preventDefault(); depth = 0; overlay.classList.remove('show')
    shelf.importDataTransfer(e.dataTransfer, { baseFolder: shelf.currentFolder() }).catch(err => toast(err.message))
  })
}

// ---------------- startup ----------------
async function start() {
  // after a reload we always start on the library, so drop a stale "reader" history marker
  if (history.state?.screen) history.replaceState(null, '')
  S.init()
  notes.initNotes()
  shelf.initShelf({ onOpenBook: id => reader.openBook(id) })
  reader.initReader({ onClose: () => shelf.renderShelf() })
  bindPanel()
  bindGlobal()
  bindCloud()
  bindExport()
  bindUpdates()
  syncPanel()
  await sync.init()
  renderCloud()

  $('#format-list').textContent = 'Supported: ' + allExtensions()
    .filter(x => !['fb2.zip', 'prc', 'fbz', 'jpeg', 'ndjson', 'geojson'].includes(x))
    .map(x => x.toUpperCase()).join(', ')
  await shelf.renderShelf()

  // Installed app on Windows: "Open with → Reader" from Explorer
  if ('launchQueue' in window) {
    launchQueue.setConsumer(async params => {
      if (!params.files?.length) return
      shelf.importFiles(await Promise.all(params.files.map(h => h.getFile()))).catch(e => toast(e.message))
    })
  }

  // ?open=samples/book.epub opens a same-origin URL (handy for testing / links)
  const url = new URLSearchParams(location.search).get('open')
  if (url) {
    try {
      const u = new URL(url, location.href)
      if (u.origin !== location.origin) throw new Error('Only files from this site can be opened by link')
      const res = await fetch(u)
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
      const blob = await res.blob()
      history.replaceState(null, '', location.pathname)
      await shelf.importFiles([new File([blob], decodeURIComponent(u.pathname.split('/').pop()), { type: blob.type })])
    } catch (e) { toast(`Couldn't open link: ${e.message}`) }
  }

  navigator.storage?.persist?.().catch(() => {})
  if ('serviceWorker' in navigator && location.protocol !== 'file:')
    navigator.serviceWorker.register('sw.js').then(settleWorkers).catch(e => console.warn('SW registration failed', e))
}

globalThis.readerApp = { handlers, settings: S.settings, shelf, reader, sync, version: VERSION }
start()
