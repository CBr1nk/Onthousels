import type { User } from '@supabase/supabase-js'
import { plainText } from './doc'
import type { Label, Note } from './types'

interface ExportOptions {
  notes: Note[]
  labels: Label[]
  user: User
  /** What this person calls a friend; blank if they're not a friend (any more). */
  nameOf: (userId: string) => string
}

/**
 * Downloads every note on the desk, both spaces and friends' shared notes included, as one JSON
 * file, each note with its pages. Notes are opened on this device, so the file is plain text that
 * anyone holding it can read. Returns how many notes went into it.
 */
export function exportNotes({ notes, labels, user, nameOf }: ExportOptions): number {
  const labelName = new Map(labels.map(l => [l.id, l.name]))
  const pagesOf = new Map<string, Note[]>()
  for (const n of notes) if (n.parent_id) pagesOf.set(n.parent_id, [...(pagesOf.get(n.parent_id) ?? []), n])

  const body = (n: Note) => ({
    id: n.id,
    title: n.title,
    mode: n.mode,
    text: plainText(n.content),
    // The editor's own document, which keeps formatting and ticked items.
    content: n.content,
    created_at: n.created_at,
    updated_at: n.updated_at,
  })

  const top = notes.filter(n => !n.parent_id)
  const data = {
    app: 'Onthousels',
    format: 1,
    exported_at: new Date().toISOString(),
    account: user.email,
    notes: top.map(n => ({
      ...body(n),
      space: n.space,
      pinned: n.pinned,
      owner: n.user_id === user.id ? 'me' : nameOf(n.user_id) || 'a friend',
      shared_with: n.shares.map(id => nameOf(id) || 'a friend'),
      labels: n.labelIds.flatMap(id => labelName.get(id) ?? []),
      pages: (pagesOf.get(n.id) ?? []).sort((a, b) => a.position - b.position).map(body),
    })),
  }

  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
  const a = document.createElement('a')
  a.href = url
  // Swedish dates are written YYYY-MM-DD, in the local time zone.
  a.download = `onthousels-${new Date().toLocaleDateString('sv')}.json`
  a.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  return top.length
}
