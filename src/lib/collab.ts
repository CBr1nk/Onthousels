import type { JSONContent } from '@tiptap/react'
import { prosemirrorJSONToYXmlFragment, yXmlFragmentToProseMirrorRootNode, yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap'
import * as Y from 'yjs'
import { emptyDoc, hashId, normalizeChecklist } from './doc'
import { schemaFor } from './schema'
import type { NoteMode } from './types'

/*
 * A note as a shared document.
 *
 * While a note is open, it's held as a Yjs document: the title as text, the body as one fragment
 * per mode, and the current mode. Friends with the same note open swap changes to it (see
 * live.ts), so both see each other's typing as it happens and nothing is lost when they type at
 * once. The note itself is still saved as plain JSON, read from this document.
 */

/** Changes that came from a friend. */
export const REMOTE = 'remote'
/** The document being built from the saved note. */
export const SEED = 'seed'

export interface Person {
  userId: string
  name: string
}

export interface NoteState {
  title: string
  content: JSONContent
  mode: NoteMode
}

export const meta = (doc: Y.Doc) => doc.getMap<NoteMode>('meta')
export const titleText = (doc: Y.Doc) => doc.getText('title')

/** Sorted-key JSON, so the same note reads the same however its keys happened to be ordered. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return `{${Object.keys(o)
      .filter(k => o[k] !== undefined)
      .sort()
      .map(k => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(v) ?? 'null'
}

/** A body as it's kept: a checklist one line to an item (see normalizeChecklist). */
export const tidyBody = (mode: NoteMode, content: JSONContent) => (mode === 'checklist' ? normalizeChecklist(content) : content)

/**
 * Builds the document from the saved note. It's built under an id taken from the note's own
 * contents, so two people who happen to open the same note at the same moment build identical
 * documents, and Yjs merges them into one rather than doubling the text.
 */
export function seed(doc: Y.Doc, note: NoteState) {
  // Only what everyone has alike (not, say, where each person keeps it on their desk).
  const state: NoteState = { title: note.title, mode: note.mode, content: tidyBody(note.mode, note.content) }
  const base = new Y.Doc()
  base.clientID = hashId(canonical(state))
  base.transact(() => {
    meta(base).set('mode', state.mode)
    titleText(base).insert(0, state.title)
    prosemirrorJSONToYXmlFragment(schemaFor(state.mode), state.content, base.getXmlFragment(state.mode))
  })
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(base), SEED)
  base.destroy()
}

/**
 * Rewrites the body of one mode to `content`, changing only what differs (e.g. after converting
 * text to a checklist, or ticking an item from the desk). With `switchTo`, the note switches to
 * that mode too.
 */
export function writeBody(doc: Y.Doc, mode: NoteMode, content: JSONContent, switchTo = true) {
  doc.transact(() => {
    prosemirrorJSONToYXmlFragment(schemaFor(mode), tidyBody(mode, content), doc.getXmlFragment(mode))
    if (switchTo) meta(doc).set('mode', mode)
  })
}

/**
 * The body of one mode, as it would be saved. Read from the shared document rather than from an
 * editor, so it's what everyone has, whatever any one screen is showing. Null if it can't be read.
 */
export function bodyOf(doc: Y.Doc, mode: NoteMode): JSONContent | null {
  const fragment = doc.getXmlFragment(mode)
  try {
    return yXmlFragmentToProseMirrorRootNode(fragment, schemaFor(mode)).toJSON()
  } catch {
    // Not quite in shape (two people's changes can briefly cross): read it as it stands.
    try {
      const raw = yXmlFragmentToProsemirrorJSON(fragment) as JSONContent
      if (mode === 'checklist') return normalizeChecklist(raw)
      return raw.content?.length ? raw : emptyDoc('text')
    } catch (e) {
      console.error(e)
      return null
    }
  }
}

/** Rewrites a Y.Text to match `next`, touching only the part that changed. */
export function setText(text: Y.Text, next: string) {
  const prev = text.toString()
  if (prev === next) return
  let start = 0
  while (start < prev.length && start < next.length && prev[start] === next[start]) start++
  let end = 0
  while (end < prev.length - start && end < next.length - start && prev[prev.length - 1 - end] === next[next.length - 1 - end]) end++
  text.doc!.transact(() => {
    text.delete(start, prev.length - start - end)
    text.insert(start, next.slice(start, next.length - end))
  })
}

const elements = (el: Y.XmlElement | Y.XmlFragment) => el.toArray().filter((c): c is Y.XmlElement => c instanceof Y.XmlElement)
const nestedItems = (item: Y.XmlElement) => elements(item).filter(c => c.nodeName === 'taskList').flatMap(elements)

/** A checklist item with no text, and nothing nested under it. */
function isBlankItem(item: Y.XmlElement) {
  if (nestedItems(item).length) return false
  const text = elements(item)
    .filter(c => c.nodeName !== 'taskList')
    .flatMap(p => p.toArray())
    .map(t => (t instanceof Y.XmlText ? t.toString() : 'x'))
    .join('')
  return text.trim() === ''
}

/**
 * Adds an empty item at the end of a checklist, ready to write in, unless the last line is empty
 * already. Returns the item added. (Made in the shared document itself, so it can be found again
 * by removeBlankItem whatever else changes meanwhile.)
 */
export function appendBlankItem(doc: Y.Doc): Y.XmlElement | null {
  const fragment = doc.getXmlFragment('checklist')
  const list = fragment.length ? fragment.get(fragment.length - 1) : null
  if (!(list instanceof Y.XmlElement) || list.nodeName !== 'taskList') return null
  let last = list.length ? list.get(list.length - 1) : null
  for (let deeper = last instanceof Y.XmlElement ? nestedItems(last) : []; deeper.length; ) {
    last = deeper[deeper.length - 1]
    deeper = nestedItems(last)
  }
  if (last instanceof Y.XmlElement && isBlankItem(last)) return null
  const item = new Y.XmlElement('taskItem')
  item.setAttribute('checked', false as unknown as string)
  item.insert(0, [new Y.XmlElement('paragraph')])
  doc.transact(() => list.insert(list.length, [item]))
  return item
}

/** Takes an item added by appendBlankItem out again, if it's still empty and isn't all the list has. */
export function removeBlankItem(item: Y.XmlElement) {
  const parent = item.parent
  if (!(parent instanceof Y.XmlElement) || item._item?.deleted || parent.length < 2 || !isBlankItem(item)) return
  const index = parent.toArray().indexOf(item)
  if (index >= 0) parent.delete(index, 1)
}
