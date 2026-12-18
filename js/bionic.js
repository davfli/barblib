// Bionic reading: the first part of every word is bold, so the eye jumps from
// anchor to anchor and the brain fills in the rest.
//
// Works on a book's own document: each word start is wrapped in <b data-bl>.
// The CFI code (vendor/foliate-js/epubcfi.js) skips data-bl elements, so saved
// positions and bookmarks are identical with bionic reading on or off.

// scripts that separate words with spaces (Chinese, Japanese, Thai … don't)
const WORD = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Armenian}\p{Script=Georgian}][\p{L}\p{M}]*/gu
const SKIP = new Set(['SCRIPT', 'STYLE', 'PRE', 'CODE', 'KBD', 'SAMP', 'TEXTAREA', 'svg', 'math', 'RT', 'RP', 'TITLE', 'HEAD'])

/** How many letters of a word to bold. strength: 'light' | 'normal' | 'strong' */
export function boldLength(len, strength = 'normal') {
  if (len <= 1) return len
  if (len <= 3) return 1
  const ratio = strength === 'light' ? 0.34 : strength === 'strong' ? 0.6 : 0.45
  return Math.max(1, Math.min(len - 1, Math.round(len * ratio)))
}

function skipped(node) {
  for (let n = node.parentNode; n && n.nodeType === 1; n = n.parentNode) {
    if (SKIP.has(n.nodeName) || SKIP.has(n.nodeName.toUpperCase())) return true
    if (n.hasAttribute('data-bl')) return true
  }
  return false
}

/** Bold the word starts in a document (or element). Safe to call twice. */
export function apply(root, strength = 'normal') {
  const doc = root.ownerDocument ?? root
  const body = root.body ?? root
  if (!body) return
  const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  const nodes = []
  for (let n = walker.nextNode(); n; n = walker.nextNode())
    if (n.nodeValue.trim() && !skipped(n)) nodes.push(n)

  for (const text of nodes) {
    const s = text.nodeValue
    WORD.lastIndex = 0
    let m, last = 0
    const frag = doc.createDocumentFragment()
    while ((m = WORD.exec(s))) {
      const word = m[0]
      // count letters, not combining marks, but cut on code points
      const chars = [...word]
      const n = boldLength(chars.length, strength)
      const head = chars.slice(0, n).join('')
      if (m.index > last) frag.append(s.slice(last, m.index))
      const b = doc.createElement('b')
      b.setAttribute('data-bl', '')
      b.textContent = head
      frag.append(b, word.slice(head.length))
      last = m.index + word.length
    }
    if (!last) continue
    if (last < s.length) frag.append(s.slice(last))
    text.replaceWith(frag)
  }
  body.setAttribute('data-bionic', strength)
}

/** Undo apply(). */
export function remove(root) {
  const body = root.body ?? root
  if (!body?.hasAttribute('data-bionic')) return
  const parents = new Set()
  for (const b of body.querySelectorAll('[data-bl]')) {
    parents.add(b.parentNode)
    b.replaceWith(...b.childNodes)
  }
  for (const p of parents) p.normalize()
  body.removeAttribute('data-bionic')
}

/** Bring a document to the wanted state. Returns true if it changed. */
export function sync(root, on, strength = 'normal') {
  const body = root?.body ?? root
  if (!body) return false
  const cur = body.getAttribute('data-bionic')
  if (on && cur === strength) return false
  if (!on && cur === null) return false
  if (cur !== null) remove(root)
  if (on) apply(root, strength)
  return true
}
