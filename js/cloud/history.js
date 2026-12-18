// Sync history: what each sync replaced, so you can switch it back.
//
// A sync merges this device's library with the cloud's, newest change wins. When
// that replaces something, the loser is kept here: per book the reading position,
// bookmarks, notes and details (title, folder…), a book or folder that was deleted
// on one side, and the general notes. The last few syncs are kept on this device.
//
// What is logged (base = what device and cloud agreed on after the previous sync):
//   - everything the cloud replaced on this device
//   - what this device replaced in the cloud, if it had changed there since the base
//     (so reading on one device doesn't log every page turn)
// Syncs within 30 minutes of each other share one entry, which keeps the state
// from before the first of them.
import { BOOK_GROUPS, sameSnapshot } from './merge.js'

export const KEEP = 10
const COALESCE_MS = 30 * 60_000
const MAX_ITEMS = 300

const pick = (book, group) => {
  if (!book) return null
  const out = { [group]: book[group] || 0 }
  for (const f of BOOK_GROUPS[group]) if (book[f] !== undefined) out[f] = book[f]
  return out
}
const groupEqual = (a, b, group) =>
  sameSnapshot(BOOK_GROUPS[group].map(f => a?.[f] ?? null), BOOK_GROUPS[group].map(f => b?.[f] ?? null))
const titleOf = (id, ...snaps) => {
  for (const s of snaps) { const t = s?.books?.[id]?.title; if (t) return t }
  return id.split('|')[0]
}
const folderName = (id, ...snaps) => {
  for (const s of snaps) { const n = s?.folders?.[id]?.name; if (n) return n }
  return 'Folder'
}

/**
 * Items where this device (local) and the cloud (remote) disagreed before a sync,
 * and the merged result picked one of them. Pure.
 * Each: { key, kind: 'group'|'book'|'folder'|'general', id, group, title,
 *         device, cloud, winner: 'device'|'cloud' }
 */
export function conflicts(local, remote, merged, base) {
  if (!remote) return []
  const items = []
  // a side's value differs from the base: it was changed there since the last sync
  // (no base yet, e.g. the first sync after updating: only log what the device lost)
  const changedSince = (side, fn) => !!base && fn(side, base)
  const push = (item, _deviceChanged, cloudChanged) => {
    // the device lost: always worth keeping. The cloud lost: only if it had a real change.
    if (item.winner === 'cloud' || cloudChanged) items.push(item)
  }

  // books
  const ids = new Set([...Object.keys(local.books ?? {}), ...Object.keys(remote.books ?? {})])
  for (const id of ids) {
    const L = local.books?.[id], R = remote.books?.[id], M = merged.books?.[id]
    const title = titleOf(id, merged, local, remote)
    if (!L !== !R) {
      // on one side only: an addition (not a conflict) unless the other side deleted it
      const deletedOn = L ? remote.deleted?.[`book:${id}`] : local.deleted?.[`book:${id}`]
      if (!deletedOn) continue
      const winner = !!M === !!L ? 'device' : 'cloud'
      push({ key: `book:${id}`, kind: 'book', id, title, device: L ?? null, cloud: R ?? null, winner },
        true, changedSince(remote, () => !!base.books?.[id] !== !!R))
      continue
    }
    if (!L) continue
    for (const group of Object.keys(BOOK_GROUPS)) {
      if (groupEqual(L, R, group)) continue
      const winner = M && groupEqual(M, L, group) ? 'device' : 'cloud'
      push({ key: `${group}:${id}`, kind: 'group', id, group, title,
        device: pick(L, group), cloud: pick(R, group), winner },
      true, changedSince(remote, () => !groupEqual(base.books?.[id], R, group)))
    }
  }

  // folders
  const fids = new Set([...Object.keys(local.folders ?? {}), ...Object.keys(remote.folders ?? {})])
  for (const id of fids) {
    const L = local.folders?.[id], R = remote.folders?.[id], M = merged.folders?.[id]
    const strip = f => f && { name: f.name, parentId: f.parentId ?? null }
    if (sameSnapshot(strip(L) ?? null, strip(R) ?? null)) continue
    if (!L !== !R && !(L ? remote.deleted?.[`folder:${id}`] : local.deleted?.[`folder:${id}`])) continue
    const winner = sameSnapshot(strip(M) ?? null, strip(L) ?? null) ? 'device' : 'cloud'
    push({ key: `folder:${id}`, kind: 'folder', id, title: folderName(id, merged, local, remote),
      device: L ?? null, cloud: R ?? null, winner },
    true, changedSince(remote, () => !sameSnapshot(strip(base.folders?.[id]) ?? null, strip(R) ?? null)))
  }

  // general notes
  const lg = local.general ?? { text: '', at: 0 }, rg = remote.general ?? { text: '', at: 0 }
  if ((lg.text || '') !== (rg.text || '')) {
    const winner = (merged.general?.text || '') === (lg.text || '') ? 'device' : 'cloud'
    push({ key: 'general', kind: 'general', id: 'general', title: 'General notes', device: lg, cloud: rg, winner },
      true, changedSince(remote, () => (base.general?.text || '') !== (rg.text || '')))
  }
  return items.slice(0, MAX_ITEMS)
}

/** Which side of an item the library shows now (a local snapshot): 'device', 'cloud' or null. Pure. */
export function currentSide(item, snap) {
  const is = v => {
    if (item.kind === 'group') return !!snap.books?.[item.id] && !!v && groupEqual(snap.books[item.id], v, item.group)
    if (item.kind === 'book') return !!snap.books?.[item.id] === !!v
    if (item.kind === 'folder') {
      const f = snap.folders?.[item.id]
      return !f || !v ? !f === !v : f.name === v.name && (f.parentId ?? null) === (v.parentId ?? null)
    }
    return (snap.general?.text || '') === (v?.text || '')
  }
  // both sides equal now? prefer the one that won
  const d = is(item.device), c = is(item.cloud)
  return d && c ? item.winner : d ? 'device' : c ? 'cloud' : null
}

/**
 * Add a sync's items to the history (newest first). Pure.
 * Within 30 minutes of the newest entry they join it: an item already there keeps
 * the value that lost back then, so a run of syncs can't push it out.
 */
export function record(history, items, now = Date.now()) {
  if (!items.length) return history
  const [top, ...rest] = history
  if (top && now - top.at < COALESCE_MS) {
    const byKey = new Map(top.items.map(i => [i.key, i]))
    for (const it of items) {
      const old = byKey.get(it.key)
      if (!old) { byKey.set(it.key, it); continue }
      byKey.set(it.key, {
        ...it,
        device: old.winner === 'cloud' ? old.device : it.device,
        cloud: old.winner === 'device' ? old.cloud : it.cloud,
      })
    }
    return [{ ...top, at: now, items: [...byKey.values()].slice(0, MAX_ITEMS) }, ...rest]
  }
  return [{ id: `${now}`, at: now, items }, ...history].slice(0, KEEP)
}
