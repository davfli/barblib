// Turns a reflowable book (EPUB, Kindle, FB2) into Markdown, for tools that take
// text but not ebooks. PDFs and comics have no chapter documents: not supported here.

const SKIP = new Set(['script', 'style', 'head', 'title', 'template', 'rt', 'rp', 'svg', 'math', 'audio', 'video', 'object', 'iframe'])
const BLOCK = new Set(['address', 'article', 'aside', 'blockquote', 'body', 'center', 'dd', 'details', 'div', 'dl', 'dt',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li',
  'main', 'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'ul'])
const HEADING = /^h([1-6])$/
const tag = n => (n.localName ?? '').toLowerCase()
const plain = s => s.replace(/^#+\s*/, '').replace(/[*_`\\]/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
const isHeading = b => /^#{1,6} /.test(b.text)

// "**" only works right next to the text, so spaces move outside
const wrap = (s, mark) => s.trim() ? s.replace(/^(\s*)([\s\S]*?)(\s*)$/, `$1${mark}$2${mark}$3`) : s

function inline(node) {
  if (node.nodeType === 3 || node.nodeType === 4) return node.nodeValue.replace(/[ \t\r\n]+/g, ' ')
  if (node.nodeType !== 1) return ''
  const t = tag(node)
  if (SKIP.has(t)) return ''
  if (t === 'br') return '\n'
  if (t === 'img') return ''
  const inner = [...node.childNodes].map(inline).join('')
  if (t === 'b' || t === 'strong') return wrap(inner, '**')
  if (t === 'i' || t === 'em' || t === 'cite') return wrap(inner, '*')
  if (t === 'code') return wrap(inner, '`')
  const href = t === 'a' ? node.getAttribute('href') : null
  if (href && /^https?:/i.test(href) && inner.trim()) return `[${inner.trim()}](${href})`
  return inner
}

const tidy = s => s.replace(/ *\n */g, '\n').replace(/ {2,}/g, ' ').trim()
const escapeStart = s => s.replace(/^(#{1,6} |[>+-] )/gm, '\\$1')
const indent = (s, first, rest = first) => s.split('\n').map((l, i) => !l ? l : (i ? rest : first) + l).join('\n')

/** Blocks inside a node: [{ text, toc? }]. marks: Map(element → [{ label, level }]) */
function blocks(node, marks) {
  const out = []
  let run = ''
  const flush = () => {
    const text = escapeStart(tidy(run))
    run = ''
    if (text) out.push({ text })
  }
  const join = n => blocks(n, marks).map(b => b.text).join('\n\n')
  for (const child of node.childNodes) {
    const t = child.nodeType === 1 ? tag(child) : ''
    if (SKIP.has(t)) continue
    // an inline wrapper around blocks (<a><p>…) counts as a block
    const isBlock = BLOCK.has(t) || (t && [...child.querySelectorAll('*')].some(x => BLOCK.has(tag(x))))
    if (!isBlock) { run += inline(child); continue }
    flush()
    for (const m of marks?.get(child) ?? []) out.push({ text: `${'#'.repeat(m.level)} ${m.label}`, toc: true })
    const h = t.match(HEADING)
    if (h) {
      const text = tidy(inline(child)).replace(/\n+/g, ' ').replace(/\*\*/g, '')
      // the book's title is the only "#", so chapters start at "##"
      if (text) out.push({ text: `${'#'.repeat(Math.min(6, Number(h[1]) + 1))} ${text}` })
    } else if (t === 'hr') out.push({ text: '---' })
    else if (t === 'pre') {
      const code = child.textContent.replace(/^\n|\s+$/g, '')
      if (code) out.push({ text: `\`\`\`\n${code}\n\`\`\`` })
    } else if (t === 'blockquote') {
      const text = join(child)
      if (text) out.push({ text: text.split('\n').map(l => l ? `> ${l}` : '>').join('\n') })
    } else if (t === 'ul' || t === 'ol') {
      let n = Number(child.getAttribute('start')) || 1
      const items = [...child.children].filter(c => tag(c) === 'li').map(li => {
        const text = join(li)
        const mark = t === 'ol' ? `${n++}. ` : '- '
        return text ? indent(text, mark, ' '.repeat(mark.length)) : ''
      }).filter(Boolean)
      if (items.length) out.push({ text: items.join('\n') })
    } else if (t === 'table') {
      const rows = [...child.querySelectorAll('tr')].map(tr => [...tr.children].map(c =>
        tidy(inline(c)).replace(/\n+/g, ' ').replace(/\|/g, '\\|')))
      const width = Math.max(0, ...rows.map(r => r.length))
      if (width) {
        const line = r => `| ${Array.from({ length: width }, (_, i) => r[i] ?? '').join(' | ')} |`
        out.push({ text: [line(rows[0]), `|${' --- |'.repeat(width)}`, ...rows.slice(1).map(line)].join('\n') })
      }
    } else out.push(...blocks(child, marks))
  }
  flush()
  return out
}

/** Contents entries only add a heading where the text itself has none. */
function settleHeadings(list) {
  const out = []
  for (let i = 0; i < list.length; i++) {
    const b = list[i], next = list[i + 1]
    if (b.toc) {
      if (next && isHeading(next) && !next.toc) continue
      if (out.length && isHeading(out.at(-1)) && plain(out.at(-1).text) === plain(b.text)) continue
      if (next && plain(next.text) === plain(b.text)) i++   // the title is an ordinary paragraph
    }
    out.push(b)
  }
  return out
}

/** Which element each contents entry points at: section index → [{ label, level, anchor }] */
async function tocBySection(book) {
  const map = new Map()
  const walk = async (items, depth) => {
    for (const it of items ?? []) {
      const label = it.label?.replace(/\s+/g, ' ').trim()
      if (label && it.href) {
        try {
          const r = await book.resolveHref(it.href)
          if (r?.index != null) {
            if (!map.has(r.index)) map.set(r.index, [])
            map.get(r.index).push({ label, level: Math.min(6, depth + 2), anchor: r.anchor })
          }
        } catch { /* broken contents link */ }
      }
      await walk(it.subitems, depth + 1)
    }
  }
  await walk(book.toc, 0)
  return map
}

export const countWords = s => s.match(/\S+/g)?.length ?? 0

/** All of the book's text as a list of Markdown blocks. */
export async function bookToBlocks(book, onProgress) {
  const sections = book.sections ?? []
  const toc = await tocBySection(book)
  const out = []
  for (const [i, section] of sections.entries()) {
    onProgress?.(i / sections.length)
    if (typeof section.createDocument !== 'function') continue
    let doc
    try { doc = await section.createDocument() } catch (e) { console.warn('Chapter skipped', e); continue }
    const body = doc?.body ?? doc?.querySelector?.('body') ?? doc?.documentElement
    if (!body) continue
    const marks = new Map(), start = []
    for (const { label, level, anchor } of toc.get(i) ?? []) {
      let node = null
      try { node = anchor?.(doc) } catch { /* no such place */ }
      while (node?.nodeType === 1 && node !== body && !BLOCK.has(tag(node))) node = node.parentElement
      if (node?.nodeType === 1 && node !== body && body.contains(node))
        marks.set(node, [...(marks.get(node) ?? []), { label, level }])
      else start.push({ text: `${'#'.repeat(level)} ${label}`, toc: true })
    }
    const list = blocks(body, marks)
    if (list.length) out.push(...settleHeadings([...start, ...list]))
  }
  return out.map(b => b.text)
}

/** Splits at paragraph borders so that no part has more than maxWords words. */
export function splitBlocks(list, maxWords) {
  const parts = [[]]
  let words = 0
  for (const b of list) {
    const n = countWords(b)
    if (words && words + n > maxWords) { parts.push([]); words = 0 }
    parts.at(-1).push(b)
    words += n
  }
  return parts
}
