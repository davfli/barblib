// Getting things out of barbLib as real files: original book files, Markdown text,
// notes. They go to the browser's downloads, the system share sheet, or an "export
// folder" on this computer. Pinned in Explorer, that folder is one click away in the
// upload dialog of any website.
import * as lib from './library.js'
import * as sync from './cloud/sync.js'
import * as drive from './cloud/drive.js'
import { extOf } from './util.js'
import { toast, confirmDialog, showMenu } from './ui.js'

const FOLDER_KEY = 'export.folder'   // FileSystemDirectoryHandle, this device only
const OWNERS_KEY = 'export.owners'   // { file name: book id }, so books never overwrite each other
// NotebookLM accepts a limited number of words per source; Google's help has said 200,000
const MAX_WORDS = 190_000
const NO_TEXT = new Set(['pdf', 'cbz'])

export const folderSupported = 'showDirectoryPicker' in window
export const canMarkdown = b => b.handler === 'ebook' && !NO_TEXT.has(String(b.fmt).toLowerCase())

export const safeName = s => {
  const n = String(s ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim()
    .slice(0, 120).replace(/[. ]+$/, '')
  return !n ? 'Untitled' : /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(n) ? `${n}_` : n
}

const run = fn => async (...args) => {
  try { return await fn(...args) } catch (e) {
    if (e.name === 'AbortError') return
    console.warn(e)
    toast(`Export failed: ${e.message}`, 5000)
  }
}

// ---------------- making the files ----------------
async function originals(b) {
  if ((await lib.getBook(b.id))?.local === false) {
    if (!drive.hasToken()) await sync.reconnect()
    await sync.ensureLocal(b.id, p => toast(`Downloading ${b.title}… ${Math.round(p * 100)}%`, 60_000))
    toast(`${b.title} is downloaded`)
  }
  const files = await lib.getFiles(b.id)
  if (!files?.length) throw new Error('This book has no file on this device')
  return files
}

const mdFile = (name, text) => new File([text], `${safeName(name)}.md`, { type: 'text/markdown' })
const heading = b => `# ${b.title}\n${b.author ? `\n${b.author}\n` : ''}`

export async function markdownFiles(b, [file]) {
  toast(`Converting ${b.title}…`, 60_000)
  const [{ makeBook }, md] = await Promise.all([import('../vendor/foliate-js/view.js'), import('./markdown.js')])
  const book = await makeBook(file)
  try {
    const list = await md.bookToBlocks(book, p => toast(`Converting ${b.title}… ${Math.round(p * 100)}%`, 60_000))
    if (!list.length) throw new Error('No text found in this book')
    const parts = md.splitBlocks(list, MAX_WORDS)
    return parts.map((p, i) => {
      const suffix = parts.length > 1 ? ` (part ${i + 1} of ${parts.length})` : ''
      return mdFile(b.title + suffix, `${heading({ ...b, title: b.title + suffix })}\n${p.join('\n\n')}\n`)
    })
  } finally { try { book.destroy?.() } catch { /* already closed */ } }
}

/** Notes as Markdown, without the internal codes of the 📍 links. */
export const notesText = (b, text) => `${heading(b)}\n${text.replace(/📍\[[a-z0-9]{3,10}\]\s*/g, '📍 ').trim()}\n`
const notesFile = (b, text) => mdFile(b.id ? `${b.title} - notes` : b.title, notesText(b, text))

// ---------------- where they go ----------------
function download(files) {
  for (const f of files) {
    const url = URL.createObjectURL(f)
    const a = Object.assign(document.createElement('a'), { href: url, download: f.name })
    document.body.append(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }
  toast(files.length === 1 ? `Saved ${files[0].name}` : `Saved ${files.length} files`)
}

export const getFolder = async () => folderSupported ? await lib.getKV(FOLDER_KEY) ?? null : null
export const forgetFolder = () => lib.setKV(FOLDER_KEY, undefined)
export async function chooseFolder() {
  const dir = await showDirectoryPicker({ id: 'barblib-export', mode: 'readwrite', startIn: 'documents' })
  await lib.setKV(FOLDER_KEY, dir)
  return dir
}

/** The folder, ready to write. Must run right after a click (the browser may ask). */
async function openFolder() {
  const dir = await getFolder()
  if (!dir) return chooseFolder()
  const mode = { mode: 'readwrite' }
  if (await dir.queryPermission(mode) !== 'granted' && await dir.requestPermission(mode) !== 'granted')
    throw new Error('barbLib may not write to the export folder')
  return dir
}

const exists = async (dir, name) => {
  try { await dir.getFileHandle(name); return true } catch (e) {
    if (e.name === 'NotFoundError') return false
    if (e.name === 'TypeMismatchError') return true
    throw e
  }
}

async function writeFiles(dir, owner, files) {
  const owners = await lib.getKV(OWNERS_KEY) ?? {}
  for (const f of files) {
    const dot = f.name.lastIndexOf('.')
    const ext = dot > 0 ? f.name.slice(dot) : ''
    const base = safeName(dot > 0 ? f.name.slice(0, dot) : f.name)
    let name = base + ext
    // replace our own earlier export, never anything else
    for (let n = 2; owners[name] !== owner && await exists(dir, name); n++) name = `${base} (${n})${ext}`
    const w = await (await dir.getFileHandle(name, { create: true })).createWritable()
    try { await w.write(f); await w.close() } catch (e) { await w.abort().catch(() => {}); throw e }
    owners[name] = owner
    await lib.setKV(OWNERS_KEY, owners)
  }
}

/** Original + Markdown (where possible) + notes of one book. */
async function putBook(dir, b) {
  const files = await originals(b)
  await writeFiles(dir, b.id, files)
  const cur = await lib.getBook(b.id)
  if (cur?.notes?.trim()) await writeFiles(dir, `${b.id}:notes`, [notesFile(cur, cur.notes)])
  if (canMarkdown(b)) await writeFiles(dir, `${b.id}:text`, await markdownFiles(b, files))
}

const toFolder = run(async b => {
  const dir = await openFolder()
  await putBook(dir, b)
  toast(`${b.title} is in your “${dir.name}” folder`)
})

export const exportLibrary = run(async () => {
  const dir = await openFolder()
  const all = await lib.listBooks()
  const books = all.filter(b => b.local !== false)
  const failed = []
  for (const b of books) {
    try { await putBook(dir, b) } catch (e) { console.warn(b.title, e); failed.push(b.title) }
  }
  const cloud = all.length - books.length
  toast([`${books.length - failed.length} of ${all.length} books are in “${dir.name}”`,
    cloud && `${cloud} only in the cloud, not copied`,
    failed.length && `problems with: ${failed.slice(0, 3).join(', ')}${failed.length > 3 ? '…' : ''}`]
    .filter(Boolean).join(' · '), 8000)
})

// ---------------- share sheet ----------------
const canShare = files => { try { return !!navigator.canShare?.({ files }) } catch { return false } }
const EXT_TYPE = { epub: 'application/epub+zip', pdf: 'application/pdf' }
const typed = f => f.type ? f : new File([f], f.name, { type: EXT_TYPE[extOf(f.name)] ?? '' })
const probe = b => new File(['x'], `x.${b.fmt}`, { type: EXT_TYPE[b.fmt] ?? '' })

const share = run(async b => {
  const files = (await originals(b)).map(typed)
  if (!canShare(files)) throw new Error('This browser cannot share this kind of file')
  try { await navigator.share({ files, title: b.title }) } catch (e) {
    if (e.name !== 'NotAllowedError') throw e
    // fetching the file took too long after the click: ask for a fresh one
    if (await confirmDialog({ title: `“${b.title}” is ready`, okLabel: 'Share' })) await navigator.share({ files, title: b.title })
  }
})

// ---------------- menus ----------------
const saveOriginal = run(async b => download(await originals(b)))
const saveMarkdown = run(async b => download(await markdownFiles(b, await originals(b))))
const copyText = run(async text => { await navigator.clipboard.writeText(text); toast('Notes copied') })

export function showExportMenu(b, at) {
  const notes = b.notes?.trim()
  showMenu([
    { label: `Save original file (${String(b.fmt).toUpperCase()})`, icon: 'download', onclick: () => saveOriginal(b) },
    ...(canMarkdown(b) ? [{ label: 'Save as text (Markdown)', icon: 'notes', onclick: () => saveMarkdown(b) }] : []),
    ...(folderSupported ? [{ label: 'Put in export folder', icon: 'folder', onclick: () => toFolder(b) }] : []),
    ...(canShare([probe(b)]) ? [{ label: 'Share…', icon: 'upload', onclick: () => share(b) }] : []),
    ...(notes ? [{ label: 'Save notes', icon: 'quote', onclick: () => download([notesFile(b, notes)]) }] : []),
  ], at)
}

/** b: { id?, title, author? } of the notebook that is showing. */
export function showNotesExportMenu(b, text, at) {
  if (!text.trim()) { toast('There are no notes here yet'); return }
  showMenu([
    { label: 'Copy notes', icon: 'quote', onclick: () => copyText(notesText(b, text)) },
    { label: 'Save notes as a file', icon: 'download', onclick: () => download([notesFile(b, text)]) },
    ...(folderSupported ? [{ label: 'Put in export folder', icon: 'folder', onclick: run(async () => {
      const dir = await openFolder()
      await writeFiles(dir, `${b.id ?? 'general'}:notes`, [notesFile(b, text)])
      toast(`Notes are in your “${dir.name}” folder`)
    }) }] : []),
  ], at)
}
