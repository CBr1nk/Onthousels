import type { JSONContent } from '@tiptap/react'
import { seal, wrapNoteKey } from './crypto'
import { Unreachable, type Keyring } from './keyring'
import { loadOutbox, saveOutbox } from './offline'
import { supabase } from './supabase'
import type { Label, Note, NoteDraft, Space } from './types'

/** A write waiting to reach Supabase. Plain data, so it survives on the device until it's sent. */
export type Op =
  | { kind: 'upsertNote'; row: NoteDraft }
  /** Saves a note someone else owns: never creates one, and leaves its space and pinning alone. */
  | { kind: 'updateNote'; row: Omit<NoteDraft, 'space' | 'pinned'> }
  | { kind: 'deleteNote'; id: string }
  | { kind: 'insertNote'; row: Omit<Note, 'labelIds' | 'shares'> }
  | { kind: 'insertNoteLabels'; rows: { note_id: string; label_id: string }[] }
  | { kind: 'insertLabel'; label: Label }
  | { kind: 'updateLabel'; id: string; name: string }
  | { kind: 'deleteLabel'; id: string }
  | { kind: 'addNoteLabel'; noteId: string; labelId: string }
  | { kind: 'removeNoteLabel'; noteId: string; labelId: string }
  | { kind: 'insertShares'; rows: { note_id: string; user_id: string; space: Space; pinned: boolean }[] }
  | { kind: 'renameNote'; id: string; title: string }
  /** Where a note sits among its note's pages, or among its owner's tabs. */
  | { kind: 'setPosition'; id: string; position: number }
  /** Where a friend's note sits among this person's tabs. */
  | { kind: 'setSharePosition'; noteId: string; userId: string; position: number }
  | { kind: 'removeShare'; noteId: string; userId: string }
  /** Hands a friend the key to a note shared with them (they had none yet, or have new keys). */
  | { kind: 'wrapShareKey'; noteId: string; userId: string }

/** What a sealed note's plain columns hold: nothing (the column default). */
const BLANK = { type: 'doc', content: [] }

/**
 * Title and body sealed with the note's key. A friend's note that its owner hasn't sealed yet
 * (they haven't signed in since notes were encrypted) has no key, and is written as it is.
 */
async function sealed(keyring: Keyring, id: string, fields: { title?: string; content?: JSONContent }) {
  const key = keyring.keyFor(id)
  if (!key) return fields
  return {
    ...(fields.title !== undefined && { title: '', title_enc: await seal(key, fields.title) }),
    ...(fields.content !== undefined && { content: BLANK, body_enc: await seal(key, JSON.stringify(fields.content)) }),
  }
}

/** The note's key wrapped for a friend, once both are to hand. */
async function keyForFriend(keyring: Keyring, noteId: string, friendId: string) {
  const key = keyring.keyFor(noteId)
  const friend = key && (await keyring.friend(friendId))
  return key && friend ? { wrapped_key: await wrapNoteKey(key, friend.key), recipient_fpr: friend.fingerprint } : null
}

const nothingToDo = { status: 204, error: null }

/** Sends a write, sealing notes on the way: they're only ever plain on this device. */
async function send(op: Op, keyring: Keyring) {
  switch (op.kind) {
    // Always this person's own note.
    case 'upsertNote': {
      const { id, title, content, ...fields } = op.row
      await keyring.ensure(id)
      return supabase.from('notes').upsert({ id, ...fields, ...(await sealed(keyring, id, { title, content })) })
    }
    case 'updateNote': {
      const { id, title, content, mode } = op.row
      return supabase.from('notes').update({ mode, ...(await sealed(keyring, id, { title, content })) }).eq('id', id)
    }
    case 'deleteNote':
      return supabase.from('notes').delete().eq('id', op.id)
    // Inserts ignore duplicates so a retry after a lost reply doesn't fail.
    // A page is sealed with its note's key.
    case 'insertNote': {
      const { title, content, ...row } = op.row
      if (row.parent_id) keyring.link(row.id, row.parent_id)
      if (row.user_id === keyring.userId) await keyring.ensure(row.parent_id ?? row.id)
      return supabase.from('notes').upsert({ ...row, ...(await sealed(keyring, row.id, { title, content })) }, { ignoreDuplicates: true })
    }
    case 'insertNoteLabels':
      return supabase.from('note_labels').upsert(op.rows, { ignoreDuplicates: true })
    case 'insertLabel':
      return supabase.from('labels').upsert(op.label, { ignoreDuplicates: true })
    case 'updateLabel':
      return supabase.from('labels').update({ name: op.name }).eq('id', op.id)
    case 'deleteLabel':
      return supabase.from('labels').delete().eq('id', op.id)
    case 'addNoteLabel':
      return supabase.from('note_labels').upsert({ note_id: op.noteId, label_id: op.labelId }, { ignoreDuplicates: true })
    case 'removeNoteLabel':
      return supabase.from('note_labels').delete().match({ note_id: op.noteId, label_id: op.labelId })
    case 'insertShares': {
      const rows = await Promise.all(op.rows.map(async r => ({ ...r, ...(await keyForFriend(keyring, r.note_id, r.user_id)) })))
      return supabase.from('note_shares').upsert(rows, { ignoreDuplicates: true })
    }
    case 'wrapShareKey': {
      const key = await keyForFriend(keyring, op.noteId, op.userId)
      if (!key) return nothingToDo
      return supabase.from('note_shares').update(key).match({ note_id: op.noteId, user_id: op.userId })
    }
    case 'removeShare':
      return supabase.from('note_shares').delete().match({ note_id: op.noteId, user_id: op.userId })
    case 'renameNote':
      return supabase.from('notes').update(await sealed(keyring, op.id, { title: op.title })).eq('id', op.id)
    case 'setPosition':
      return supabase.from('notes').update({ position: op.position }).eq('id', op.id)
    case 'setSharePosition':
      return supabase.from('note_shares').update({ position: op.position }).match({ note_id: op.noteId, user_id: op.userId })
  }
}

const isSave = (op: Op) => op.kind === 'upsertNote' || op.kind === 'updateNote'

const noteOf = (op: Op) =>
  op.kind === 'upsertNote' || op.kind === 'updateNote' || op.kind === 'insertNote'
    ? op.row.id
    : op.kind === 'deleteNote' || op.kind === 'renameNote' || op.kind === 'setPosition'
      ? op.id
      : null

// No connection (0), an expired session still waiting to refresh (401), or a server
// having a moment. Anything else is a real rejection that retrying won't fix.
const retryable = (status: number) => status === 0 || status === 401 || status === 408 || status === 429 || status >= 500

export interface OutboxEvents {
  /** Pending count changed, or sending started or stopped failing for want of a connection. */
  onChange: (pending: number, stalled: boolean) => void
  /** Supabase refused a write outright; it has been dropped. */
  onRejected: () => void
}

/**
 * Writes are kept on the device and sent one at a time, in order, so a slow autosave
 * can never land after a newer one. Without a connection they wait and retry.
 */
export function createOutbox(userId: string, keyring: Keyring, events: OutboxEvents) {
  let ops: Op[] = []
  let inFlight: Op | null = null
  let stalled = false
  let draining: Promise<boolean> | null = null
  let retryTimer: number | undefined
  let backoff = 0
  let pushes = 0

  // Writes made before the saved outbox has loaded go after the saved ones.
  const ready = loadOutbox<Op>(userId)
    .then(saved => {
      ops = [...saved, ...ops]
    })
    .catch(console.error)
    .then(() => notify())

  const notify = () => events.onChange(ops.length, stalled)
  const persist = () => ready.then(() => saveOutbox(userId, ops)).catch(console.error)

  const scheduleRetry = () => {
    window.clearTimeout(retryTimer)
    backoff = Math.min(backoff ? backoff * 2 : 5000, 60000)
    retryTimer = window.setTimeout(flush, backoff)
  }

  async function drain(): Promise<boolean> {
    await Promise.all([ready, keyring.ready])
    while (ops.length) {
      const op = ops[0]
      inFlight = op
      let status = 0
      let error: unknown = null
      try {
        ;({ status, error } = await send(op, keyring))
      } catch (e) {
        error = e
        // A failed fetch, or a friend's key that couldn't be looked up, is worth another go.
        // Anything else thrown is sealing gone wrong, which retrying won't fix.
        if (!(e instanceof Unreachable || e instanceof TypeError)) status = 400
      }
      inFlight = null
      if (error && (retryable(status) || !navigator.onLine)) {
        stalled = true
        notify()
        scheduleRetry()
        return false
      }
      ops = ops.filter(o => o !== op)
      if (error) {
        console.error(error)
        events.onRejected()
      }
      stalled = false
      backoff = 0
      persist()
      notify()
    }
    return true
  }

  /** Sends what's waiting. Resolves true once nothing is left to send. */
  function flush(): Promise<boolean> {
    window.clearTimeout(retryTimer)
    draining ??= drain().finally(() => (draining = null))
    return draining
  }

  function push(op: Op) {
    pushes++
    // Autosave rewrites a note every pause; while it waits, keep only the newest copy.
    // The copy stays where the first one was, ahead of anything that needs the note to exist.
    const id = isSave(op) ? noteOf(op) : null
    let replaced = false
    if (id) {
      for (let i = ops.length - 1; i >= 0; i--) {
        const o = ops[i]
        if (noteOf(o) !== id) continue
        if (o.kind === op.kind && o !== inFlight) {
          ops[i] = op
          replaced = true
        }
        break
      }
    }
    if (!replaced) ops.push(op)
    persist()
    notify()
    // Offline, leave it to the retry timer rather than trying on every keystroke pause.
    if (!stalled || navigator.onLine) flush()
  }

  return {
    push,
    flush,
    /** Bumps on every write, so a fetch can tell whether it raced one. */
    pushes: () => pushes,
    pending: () => ops.length,
    /** Something about this note is still on its way, so the device's copy is newer than the server's. */
    pendingFor: (noteId: string) => ops.some(o => noteOf(o) === noteId),
    dispose: () => window.clearTimeout(retryTimer),
  }
}

export type Outbox = ReturnType<typeof createOutbox>
