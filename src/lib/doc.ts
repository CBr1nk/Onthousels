import type { JSONContent } from '@tiptap/react'
import type { NoteMode } from './types'

export function emptyDoc(mode: NoteMode): JSONContent {
  return mode === 'checklist'
    ? { type: 'doc', content: [{ type: 'taskList', content: [taskItem([], false)] }] }
    : { type: 'doc', content: [{ type: 'paragraph' }] }
}

function taskItem(inline: JSONContent[], checked: boolean): JSONContent {
  return {
    type: 'taskItem',
    attrs: { checked },
    content: [inline.length ? { type: 'paragraph', content: inline } : { type: 'paragraph' }],
  }
}

interface Line {
  inline: JSONContent[]
  checked: boolean
}

/** Flattens a document into its lines of inline content, splitting soft line breaks. */
function collectLines(node: JSONContent, checked = false, out: Line[] = []): Line[] {
  if (node.type === 'paragraph' || node.type === 'heading') {
    let current: JSONContent[] = []
    for (const child of node.content ?? []) {
      if (child.type === 'hardBreak') {
        out.push({ inline: current, checked })
        current = []
      } else {
        current.push(child)
      }
    }
    out.push({ inline: current, checked })
    return out
  }
  const itemChecked = node.type === 'taskItem' ? Boolean(node.attrs?.checked) : checked
  for (const child of node.content ?? []) collectLines(child, itemChecked, out)
  return out
}

const hasText = (line: Line) => line.inline.some(n => (n.text ?? '').trim() !== '')

export function toChecklist(doc: JSONContent): JSONContent {
  const lines = collectLines(doc).filter(hasText)
  if (!lines.length) return emptyDoc('checklist')
  return { type: 'doc', content: [{ type: 'taskList', content: lines.map(l => taskItem(l.inline, l.checked)) }] }
}

export function toText(doc: JSONContent): JSONContent {
  const lines = collectLines(doc).filter(hasText)
  if (!lines.length) return emptyDoc('text')
  return { type: 'doc', content: lines.map(l => ({ type: 'paragraph', content: l.inline })) }
}

export function plainText(node: JSONContent): string {
  if (node.text) return node.text
  return (node.content ?? []).map(plainText).join(' ')
}

export function isBlank(title: string, content: JSONContent): boolean {
  return title.trim() === '' && plainText(content).trim() === ''
}

/** A checklist item's own text (without the items nested under it). */
const ownText = (item: JSONContent) =>
  (item.content ?? [])
    .filter(c => c.type !== 'taskList')
    .map(plainText)
    .join(' ')

/** Every task item in pre-order (matching NoteRenderer's numbering). */
function taskItems(doc: JSONContent): JSONContent[] {
  const out: JSONContent[] = []
  const walk = (node: JSONContent) => {
    if (node.type === 'taskItem') out.push(node)
    node.content?.forEach(walk)
  }
  walk(doc)
  return out
}

/** The n-th task item (pre-order, matching NoteRenderer's numbering). */
export function taskAt(doc: JSONContent, index: number): { text: string; checked: boolean } | null {
  const item = taskItems(doc)[index]
  return item ? { text: ownText(item), checked: Boolean(item.attrs?.checked) } : null
}

/**
 * Ticks or unticks an item that was seen as the n-th, reading `text`. The list may have changed
 * since (a friend writing in it), so if the n-th item no longer reads that, the first that does is
 * used instead. Null if there's no such item any more.
 */
export function setTaskChecked(doc: JSONContent, index: number, text: string, checked: boolean): JSONContent | null {
  const items = taskItems(doc)
  const target = ownText(items[index] ?? {}) === text ? items[index] : items.find(i => ownText(i) === text && Boolean(i.attrs?.checked) !== checked)
  if (!target) return null
  const walk = (node: JSONContent): JSONContent => {
    const next = node === target ? { ...node, attrs: { ...node.attrs, checked } } : node
    return next.content ? { ...next, content: next.content.map(walk) } : next
  }
  return walk(doc)
}

/** Small stable hash so each note keeps the same paper tone across renders. */
export function hashId(id: string): number {
  let h = 2166136261
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619)
  return h >>> 0
}

export function countDone(node: JSONContent): number {
  const self = node.type === 'taskItem' && node.attrs?.checked ? 1 : 0
  return (node.content ?? []).reduce((sum, child) => sum + countDone(child), self)
}

/** Drops ticked items, along with anything nested under them. */
export function withoutDone(doc: JSONContent): JSONContent {
  const prune = (node: JSONContent): JSONContent | null => {
    if (node.type === 'taskItem' && node.attrs?.checked) return null
    if (!node.content) return node
    const content = node.content.map(prune).filter((n): n is JSONContent => n !== null)
    if (node.type === 'taskList' && !content.length) return null
    return { ...node, content }
  }
  const next = prune(doc)
  return next?.content?.length ? next : emptyDoc('checklist')
}

/** A checklist item on its own, with how deeply it's nested. Items nested under it follow it. */
export interface FlatTask {
  depth: number
  attrs: JSONContent['attrs']
  /** Its own text (everything but the items nested under it). */
  blocks: JSONContent[]
}

/** A checklist's items in reading order (the order they appear on screen). */
export function flattenTasks(doc: JSONContent): FlatTask[] {
  const out: FlatTask[] = []
  const walk = (list: JSONContent, depth: number) => {
    for (const item of list.content ?? []) {
      if (item.type !== 'taskItem') continue
      out.push({ depth, attrs: item.attrs, blocks: (item.content ?? []).filter(c => c.type !== 'taskList') })
      for (const child of item.content ?? []) if (child.type === 'taskList') walk(child, depth + 1)
    }
  }
  for (const node of doc.content ?? []) if (node.type === 'taskList') walk(node, 0)
  return out
}

/** The other way round: a checklist document from items in reading order. */
export function buildTasks(flat: FlatTask[]): JSONContent {
  const top: JSONContent[] = []
  const open: { depth: number; item: JSONContent }[] = []
  for (const f of flat) {
    const item: JSONContent = { type: 'taskItem', ...(f.attrs && { attrs: f.attrs }), content: [...f.blocks] }
    while (open.length && open[open.length - 1].depth >= f.depth) open.pop()
    const parent = open[open.length - 1]?.item
    if (!parent) {
      top.push(item)
    } else {
      let list = parent.content!.find(c => c.type === 'taskList')
      if (!list) parent.content!.push((list = { type: 'taskList', content: [] }))
      list.content!.push(item)
    }
    open.push({ depth: f.depth, item })
  }
  return top.length ? { type: 'doc', content: [{ type: 'taskList', content: top }] } : emptyDoc('checklist')
}

const isLine = (n: JSONContent | undefined) => n?.type === 'paragraph' && !n.content?.some(c => c.type === 'hardBreak')
const isNormalItem = (item: JSONContent): boolean => {
  const [first, ...rest] = item.content ?? []
  return item.type === 'taskItem' && isLine(first) && rest.every(isNormalList)
}
const isNormalList = (list: JSONContent): boolean => list.type === 'taskList' && Boolean(list.content?.length) && list.content!.every(isNormalItem)

/**
 * A checklist with one line to each item, each with its own checkbox. Lists saved before that
 * was kept to can hold an item with several lines (all but the first without a checkbox), lines
 * split by soft breaks, or more than one list; each line becomes an item of its own, and the
 * lists one list. A checklist that's fine already comes back as it is.
 */
export function normalizeChecklist(doc: JSONContent): JSONContent {
  if (doc.type === 'doc' && doc.content?.length === 1 && isNormalList(doc.content[0])) return doc
  const flat: FlatTask[] = []
  const line = (depth: number, attrs: FlatTask['attrs'], inline: JSONContent[]) =>
    flat.push({ depth, attrs, blocks: [inline.length ? { type: 'paragraph', content: inline } : { type: 'paragraph' }] })

  const addItem = (node: JSONContent, depth: number) => {
    if (node.type === 'taskList') return node.content?.forEach(n => addItem(n, depth))
    if (node.type !== 'taskItem') return collectLines(node).forEach(l => line(depth, undefined, l.inline))
    let first = true
    for (const child of node.content ?? []) {
      if (child.type === 'taskList') {
        child.content?.forEach(n => addItem(n, depth + 1))
        continue
      }
      for (const l of collectLines(child)) {
        // Lines that were part of a ticked item stay ticked.
        line(depth, first ? node.attrs : node.attrs && { ...node.attrs }, l.inline)
        first = false
      }
    }
    if (first) line(depth, node.attrs, [])
  }
  doc.content?.forEach(n => addItem(n, 0))

  // Each item at most one level deeper than the one above it.
  let prev = -1
  for (const f of flat) prev = f.depth = Math.min(f.depth, prev + 1)
  return buildTasks(flat)
}

const blankTask = (t: FlatTask) => t.blocks.every(b => plainText(b).trim() === '')

/**
 * Drops empty items left at the end of a checklist, keeping at least `keep` items (a saved list
 * keeps one, so it's still a list; a card shows none). Returns the same document if there's
 * nothing to drop, including for anything that isn't a checklist.
 */
export function withoutBlankEnd(doc: JSONContent, keep = 1): JSONContent {
  const flat = flattenTasks(doc)
  let end = flat.length
  while (end > keep && blankTask(flat[end - 1])) end--
  if (end === flat.length) return doc
  return end ? buildTasks(flat.slice(0, end)) : { type: 'doc', content: [] }
}
