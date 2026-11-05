import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { RealtimeChannel } from '@supabase/supabase-js'
import { open } from '../lib/crypto'
import { withoutBlankEnd } from '../lib/doc'
import { uuid } from '../lib/id'
import type { Keyring, PublishedKey } from '../lib/keyring'
import { keepStorage, loadSnapshot, saveSnapshot, type Snapshot } from '../lib/offline'
import { createOutbox } from '../lib/outbox'
import { supabase } from '../lib/supabase'
import type { Friend, FriendshipRow, Label, Note, NoteDraft, Space } from '../lib/types'

type NoteFields = Omit<Note, 'labelIds' | 'shares'>

/** A note as the server keeps it: title and body sealed (see lib/crypto.ts), the rest in the open. */
interface SealedFields extends NoteFields {
  title_enc: string | null
  body_enc: string | null
}

interface NoteRow extends SealedFields {
  note_labels: { label_id: string }[]
  /** `wrapped_key` is the note's key wrapped for that friend, under their key `recipient_fpr`. */
  note_shares: { user_id: string; space: Space; pinned: boolean; position: number; wrapped_key: string | null; recipient_fpr: string | null }[]
}

const NOTE_COLUMNS =
  'id, user_id, title, content, title_enc, body_enc, mode, space, pinned, parent_id, position, created_at, updated_at, note_labels(label_id), note_shares(user_id, space, pinned, position, wrapped_key, recipient_fpr)'
const FRIEND_COLUMNS = 'id, requester_id, requester_email, addressee_email, addressee_id, status, requester_alias, addressee_alias, created_at'

const toNote =
  (me: string) =>
  ({ note_labels, note_shares, title_enc: _, body_enc: __, ...row }: NoteRow): Note => {
    const mine = row.user_id === me
    const share = note_shares.find(s => s.user_id === me)
    return {
      ...row,
      // A shared note sits wherever the friend it was shared with keeps it, pinned or not, in their
      // order. (A page has no share of its own: it goes with its note, in the note's order.)
      space: mine ? row.space : (share?.space ?? row.space),
      pinned: mine ? row.pinned : (share?.pinned ?? false),
      position: mine || !share ? row.position : share.position,
      labelIds: note_labels.map(l => l.label_id),
      shares: mine ? note_shares.map(s => s.user_id) : [],
    }
  }

/** A note's title and body, opened with its key. Null if this device can't open them (yet). */
async function reveal(row: SealedFields, keyring: Keyring): Promise<Pick<Note, 'title' | 'content'> | null> {
  // Written before notes were encrypted, and not sealed since.
  if (row.title_enc == null && row.body_enc == null) return { title: row.title, content: row.content }
  const key = keyring.keyFor(row.id)
  if (!key) return null
  try {
    return {
      title: row.title_enc == null ? row.title : await open(key, row.title_enc),
      content: row.body_enc == null ? row.content : JSON.parse(await open(key, row.body_enc)),
    }
  } catch {
    return null
  }
}

/**
 * Gets each note's key (this person's own, or a friend's from the copy wrapped on its share), then
 * opens everything sealed with it. A friend's note this device can't open is left out until the
 * friend hands over the key, which their app does the next time it loads.
 */
async function openRows(rows: NoteRow[], me: string, keyring: Keyring): Promise<Note[]> {
  await Promise.all(
    rows.map(r => {
      if (r.parent_id) return keyring.link(r.id, r.parent_id)
      if (r.user_id === me) return keyring.ensure(r.id)
      const wrapped = r.note_shares.find(s => s.user_id === me)?.wrapped_key
      return wrapped && keyring.unwrap(r.id, wrapped)
    }),
  )
  const opened = await Promise.all(rows.map(async r => ({ r, fields: await reveal(r, keyring) })))
  return opened.flatMap(({ r, fields }) => (fields ? [toNote(me)({ ...r, ...fields })] : []))
}

const toFriend =
  (me: string) =>
  (r: FriendshipRow): Friend =>
    r.requester_id === me
      ? { id: r.id, userId: r.addressee_id, email: r.addressee_email, name: r.requester_alias, status: r.status, incoming: false }
      : { id: r.id, userId: r.requester_id, email: r.requester_email, name: r.addressee_alias, status: r.status, incoming: true }

/** Copies kept by an earlier version have no spaces, owners or friends. */
const upgrade = (userId: string, s: Snapshot): Required<Snapshot> => ({
  notes: s.notes.map(n => ({
    ...n,
    user_id: n.user_id ?? userId,
    space: n.space ?? 'personal',
    pinned: n.pinned ?? false,
    parent_id: n.parent_id ?? null,
    position: n.position ?? 0,
    shares: n.shares ?? [],
  })),
  labels: s.labels.map(l => ({ ...l, space: l.space ?? 'personal' })),
  friendships: s.friendships ?? [],
})

/** How long things must be quiet before catching up on a change that had to be passed over. */
const QUIET = 2500

const byName = (a: Label, b: Label) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })

export function useNotes(userId: string, keyring: Keyring, onError: (message: string) => void) {
  const [notes, setNotes] = useState<Note[]>([])
  const [labels, setLabels] = useState<Label[]>([])
  const [friendships, setFriendships] = useState<FriendshipRow[]>([])
  const [loading, setLoading] = useState(true)
  const [pending, setPending] = useState(0)
  const [online, setOnline] = useState(() => navigator.onLine)
  const [stalled, setStalled] = useState(false)

  const notesRef = useRef(notes)
  notesRef.current = notes
  const friendshipsRef = useRef(friendships)
  friendshipsRef.current = friendships
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError
  // Something is on the desk (from this device's copy or the server), so a failed fetch needn't complain.
  const hasData = useRef(false)
  // The device's copy has been read, so writing it back can't clobber it with an empty desk.
  const snapshotRead = useRef(false)

  // Every write goes through here: kept on the device, sent in order, retried while offline.
  const [outbox] = useState(() =>
    createOutbox(userId, keyring, {
      onChange: (n, s) => {
        setPending(n)
        setStalled(s)
      },
      onRejected: () => onErrorRef.current('Something didn’t save. Check your connection and try again.'),
    }),
  )

  const load = useCallback(async () => {
    // Local changes go first; until they're in, the server copy would undo them on screen.
    const sent = await outbox.flush()
    if (!sent) {
      if (!hasData.current) onErrorRef.current('Couldn’t reach your notes. Check your connection.')
      setLoading(false)
      return
    }
    const before = outbox.pushes()
    const [n, l, f, k] = await Promise.all([
      supabase.from('notes').select(NOTE_COLUMNS).order('created_at', { ascending: false }),
      supabase.from('labels').select('id, name, space'),
      supabase.from('friendships').select(FRIEND_COLUMNS).order('created_at'),
      supabase.from('public_keys').select('user_id, public_key, fingerprint'),
    ])
    if (n.error || l.error || f.error || k.error) {
      console.error(n.error ?? l.error ?? f.error ?? k.error)
      if (!hasData.current) onErrorRef.current('Couldn’t reach your notes. Check your connection.')
      setLoading(false)
      return
    }
    const rows = n.data as NoteRow[]
    await keyring.setFriends(k.data as PublishedKey[])
    const opened = await openRows(rows, userId, keyring)
    // (If a write was made mid-fetch, this copy may predate it; the next load catches up.)
    if (outbox.pushes() === before) {
      setNotes(opened)
      setLabels((l.data as Label[]).sort(byName))
      setFriendships(f.data as FriendshipRow[])
      hasData.current = true
      catchUp(rows, opened)
    }
    setLoading(false)
  }, [outbox, keyring, userId])

  /**
   * Brings the server up to date with encryption: seals this person's notes still in plain text
   * (written before notes were encrypted), and hands friends the key to notes shared with them that
   * they can't open yet (they had no keys when it was shared, or have new ones since).
   */
  const catchUp = (rows: NoteRow[], opened: Note[]) => {
    const byId = new Map(opened.map(n => [n.id, n]))
    const plain = rows.filter(r => r.user_id === userId && (r.title_enc == null || r.body_enc == null) && byId.has(r.id))
    // Notes before pages, which are sealed with their note's key.
    for (const r of [...plain.filter(r => !r.parent_id), ...plain.filter(r => r.parent_id)]) {
      const { id, title, content, mode, space, pinned } = byId.get(r.id)!
      outbox.push(
        r.parent_id
          ? { kind: 'updateNote', row: { id, title, content, mode } }
          : { kind: 'upsertNote', row: { id, title, content, mode, space, pinned } },
      )
    }
    for (const r of rows) {
      if (r.user_id !== userId || r.parent_id) continue
      for (const s of r.note_shares) {
        const fingerprint = keyring.friendFingerprint(s.user_id)
        if (fingerprint && s.recipient_fpr !== fingerprint) outbox.push({ kind: 'wrapShareKey', noteId: r.id, userId: s.user_id })
      }
    }
  }

  const loadFriends = useCallback(async () => {
    const { data, error } = await supabase.from('friendships').select(FRIEND_COLUMNS).order('created_at')
    if (error) console.error(error)
    else setFriendships(data as FriendshipRow[])
  }, [])

  useEffect(() => {
    let live = true
    keepStorage()
    // Open on this device's copy straight away, then catch up with the server.
    loadSnapshot(userId)
      .then(saved => {
        if (!live || !saved || hasData.current) return
        const s = upgrade(userId, saved)
        setNotes(s.notes)
        setLabels(s.labels)
        setFriendships(s.friendships)
        hasData.current = true
        setLoading(false)
      })
      .catch(console.error)
      .finally(() => {
        snapshotRead.current = true
        if (live) load()
      })

    // Pick up changes made on another device when returning to the tab, and send
    // anything written offline once the connection is back.
    const onVisible = () => document.visibilityState === 'visible' && load()
    const onOnline = () => {
      setOnline(true)
      load()
    }
    const onOffline = () => setOnline(false)
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    return () => {
      live = false
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
      outbox.dispose()
    }
  }, [userId, load, outbox])

  // Live news from the server: a friend editing a shared note, a note shared or unshared,
  // a friend request. The channel only carries this person's own news (see supabase/schema.sql).
  useEffect(() => {
    let live = true
    let channel: RealtimeChannel | null = null
    let joined = false
    let timer: number | undefined
    const refresh = (after = 300) => {
      window.clearTimeout(timer)
      timer = window.setTimeout(load, after)
    }

    const patch = async (row: SealedFields) => {
      // Our own newer edit is still on its way; this would only rewind it. Fetch everything again
      // once it's in (a load sends what's waiting first), rather than miss this change altogether:
      // a desk left showing an old copy would later save that old copy back over it.
      if (outbox.pendingFor(row.id)) return refresh(QUIET)
      // A note new to this device comes with labels and shares the broadcast doesn't carry.
      if (!notesRef.current.some(n => n.id === row.id)) return refresh()
      const fields = await reveal(row, keyring)
      // Sealed with a key this device doesn't have yet; a fresh load brings it.
      if (!fields) return refresh()
      if (outbox.pendingFor(row.id)) return refresh(QUIET)
      setNotes(prev =>
        prev.map(n =>
          n.id === row.id
            ? {
                ...n,
                title: fields.title,
                content: fields.content,
                mode: row.mode,
                updated_at: row.updated_at,
                space: n.user_id === userId ? row.space : n.space,
                pinned: n.user_id === userId ? row.pinned : n.pinned,
                position: n.user_id === userId || n.parent_id ? row.position : n.position,
              }
            : n,
        ),
      )
    }

    supabase.realtime
      .setAuth()
      .catch(console.error)
      .then(() => {
        if (!live) return
        channel = supabase
          .channel(`user:${userId}`, { config: { private: true } })
          .on('broadcast', { event: 'note' }, ({ payload }) => patch(payload as SealedFields))
          .on('broadcast', { event: 'note_gone' }, ({ payload }) => {
            const { id } = payload as { id: string }
            // An undone delete is on its way back.
            if (!outbox.pendingFor(id)) setNotes(prev => prev.filter(n => n.id !== id))
          })
          .on('broadcast', { event: 'refresh' }, () => refresh())
          .on('broadcast', { event: 'friends' }, () => loadFriends())
          .subscribe(status => {
            if (status !== 'SUBSCRIBED') return
            // Back after a dropped connection: catch up on whatever was missed.
            if (joined) refresh()
            joined = true
          })
      })

    return () => {
      live = false
      window.clearTimeout(timer)
      if (channel) supabase.removeChannel(channel)
    }
  }, [userId, load, loadFriends, outbox, keyring])

  // Keep the device's copy in step with the desk.
  useEffect(() => {
    if (!snapshotRead.current) return
    saveSnapshot(userId, { notes, labels, friendships }).catch(console.error)
  }, [userId, notes, labels, friendships])

  const saveNote = useCallback(
    (saved: NoteDraft) => {
      // A list is never kept with empty items at its end, whichever way it was saved.
      const draft = saved.mode === 'checklist' ? { ...saved, content: withoutBlankEnd(saved.content) } : saved
      const now = new Date().toISOString()
      const existing = notesRef.current.find(n => n.id === draft.id)
      setNotes(prev => {
        const i = prev.findIndex(n => n.id === draft.id)
        if (i === -1) {
          return [{ ...draft, user_id: userId, parent_id: null, position: 0, labelIds: [], shares: [], created_at: now, updated_at: now }, ...prev]
        }
        const next = [...prev]
        next[i] = { ...next[i], ...draft, updated_at: now }
        return next
      })
      const { id, title, content, mode, space, pinned } = draft
      // A friend's note, or a page, is only ever updated: never recreated if it's gone meanwhile.
      if (existing && (existing.user_id !== userId || existing.parent_id)) outbox.push({ kind: 'updateNote', row: { id, title, content, mode } })
      else outbox.push({ kind: 'upsertNote', row: { id, title, content, mode, space, pinned } })
    },
    [outbox, userId],
  )

  /** Shows a note's body changed on this device only, until it's saved (or put back). */
  const showContent = useCallback((id: string, content: Note['content']) => {
    setNotes(prev => prev.map(n => (n.id === id ? { ...n, content } : n)))
  }, [])

  /**
   * Deletes immediately and returns an undo function that restores the note, its pages, labels and
   * shares. For a note a friend shared, it only leaves it, which can't be undone. A page is deleted
   * by whoever it's shared with.
   */
  const deleteNote = useCallback(
    (id: string) => {
      const note = notesRef.current.find(n => n.id === id)
      const pages = notesRef.current.filter(n => n.parent_id === id)
      setNotes(prev => prev.filter(n => n.id !== id && n.parent_id !== id))
      if (note && note.user_id !== userId && !note.parent_id) {
        outbox.push({ kind: 'removeShare', noteId: id, userId })
        return null
      }
      outbox.push({ kind: 'deleteNote', id })
      return () => {
        if (!note) return
        setNotes(prev => [note, ...pages, ...prev].sort((a, b) => b.created_at.localeCompare(a.created_at)))
        const { labelIds, shares, ...row } = note
        outbox.push({ kind: 'insertNote', row })
        for (const { labelIds: _, shares: __, ...page } of pages) outbox.push({ kind: 'insertNote', row: page })
        if (labelIds.length) {
          outbox.push({ kind: 'insertNoteLabels', rows: labelIds.map(label_id => ({ note_id: id, label_id })) })
        }
        if (shares.length) {
          outbox.push({
            kind: 'insertShares',
            rows: shares.map(user_id => ({ note_id: id, user_id, space: note.space, pinned: note.pinned })),
          })
        }
      }
    },
    [outbox, userId],
  )

  const toggleNoteLabel = useCallback(
    (noteId: string, labelId: string, on: boolean) => {
      setNotes(prev =>
        prev.map(n => {
          if (n.id !== noteId) return n
          const rest = n.labelIds.filter(l => l !== labelId)
          return { ...n, labelIds: on ? [...rest, labelId] : rest }
        }),
      )
      outbox.push({ kind: on ? 'addNoteLabel' : 'removeNoteLabel', noteId, labelId })
    },
    [outbox],
  )

  /**
   * Shares one of this person's notes with a friend, or stops sharing it. The friend finds it in
   * the same space it's in here (a work note stays among their work notes), and a pinned tab
   * arrives as a tab.
   */
  const shareNote = useCallback(
    (noteId: string, space: Space, pinned: boolean, friendId: string, on: boolean) => {
      // (The note may have been saved a moment ago and not be on the desk yet; this queues behind that.)
      setNotes(prev =>
        prev.map(n => {
          if (n.id !== noteId) return n
          const rest = n.shares.filter(s => s !== friendId)
          return { ...n, shares: on ? [...rest, friendId] : rest }
        }),
      )
      outbox.push(
        on
          ? { kind: 'insertShares', rows: [{ note_id: noteId, user_id: friendId, space, pinned }] }
          : { kind: 'removeShare', noteId, userId: friendId },
      )
    },
    [outbox],
  )

  /** Adds a page to a note, at the end of its pages. Returns the page's id. */
  const addPage = useCallback(
    (parent: Pick<Note, 'id' | 'user_id' | 'space'>, title: string, mode: Note['mode'], content: Note['content']) => {
      const now = new Date().toISOString()
      const siblings = notesRef.current.filter(n => n.parent_id === parent.id)
      const page: Note = {
        id: uuid(),
        // The server files it under the note's owner and space whoever adds it; so does this copy.
        user_id: parent.user_id,
        title,
        content,
        mode,
        space: parent.space,
        pinned: false,
        parent_id: parent.id,
        position: Math.max(0, ...siblings.map(n => n.position)) + 1,
        created_at: now,
        updated_at: now,
        labelIds: [],
        shares: [],
      }
      setNotes(prev => [page, ...prev])
      keyring.link(page.id, parent.id)
      const { labelIds, shares, ...row } = page
      outbox.push({ kind: 'insertNote', row })
      return page.id
    },
    [outbox, keyring],
  )

  const renameNote = useCallback(
    (id: string, rawTitle: string) => {
      const title = rawTitle.trim().slice(0, 200)
      setNotes(prev => prev.map(n => (n.id === id ? { ...n, title } : n)))
      outbox.push({ kind: 'renameNote', id, title })
    },
    [outbox],
  )

  /** Puts notes (a note's pages, or this person's tabs) in the given order. */
  const reorder = useCallback(
    (ids: string[]) => {
      const byId = new Map(notesRef.current.map(n => [n.id, n]))
      const moved = new Map<string, number>()
      ids.forEach((id, i) => {
        const n = byId.get(id)
        if (!n || n.position === i + 1) return
        moved.set(id, i + 1)
        // A friend's tab is arranged in this person's share of it; anything else on the note itself.
        outbox.push(
          n.user_id === userId || n.parent_id
            ? { kind: 'setPosition', id, position: i + 1 }
            : { kind: 'setSharePosition', noteId: id, userId, position: i + 1 },
        )
      })
      if (moved.size) setNotes(prev => prev.map(n => (moved.has(n.id) ? { ...n, position: moved.get(n.id)! } : n)))
    },
    [outbox, userId],
  )

  const createLabel = useCallback(
    async (rawName: string, space: Space): Promise<Label | null> => {
      const name = rawName.trim().slice(0, 50)
      if (!name) return null
      const existing = labels.find(l => l.space === space && l.name.toLowerCase() === name.toLowerCase())
      if (existing) return existing
      // No need to wait for the server: the outbox sends this before any note is filed under it.
      const label = { id: uuid(), name, space }
      setLabels(prev => [...prev, label].sort(byName))
      outbox.push({ kind: 'insertLabel', label })
      return label
    },
    [labels, outbox],
  )

  const renameLabel = useCallback(
    (id: string, rawName: string) => {
      const name = rawName.trim().slice(0, 50)
      const label = labels.find(l => l.id === id)
      if (!name || !label) return
      if (labels.some(l => l.id !== id && l.space === label.space && l.name.toLowerCase() === name.toLowerCase())) return
      setLabels(prev => prev.map(l => (l.id === id ? { ...l, name } : l)).sort(byName))
      outbox.push({ kind: 'updateLabel', id, name })
    },
    [labels, outbox],
  )

  const deleteLabel = useCallback(
    (id: string) => {
      setLabels(prev => prev.filter(l => l.id !== id))
      setNotes(prev => prev.map(n => ({ ...n, labelIds: n.labelIds.filter(l => l !== id) })))
      outbox.push({ kind: 'deleteLabel', id })
    },
    [outbox],
  )

  // Friends need the server there and then (the other person has to see it), so these don't
  // go through the outbox.
  const friends = useMemo(() => friendships.map(toFriend(userId)), [friendships, userId])

  const friendFailed = useCallback((error: unknown, message = 'Couldn’t reach the server. Check your connection.') => {
    console.error(error)
    onErrorRef.current(message)
    return false
  }, [])

  const answerFriend = useCallback(
    async (id: string, accept: boolean, rawName = '') => {
      const { error } = await supabase
        .from('friendships')
        .update({ status: accept ? 'accepted' : 'declined', addressee_alias: rawName.trim().slice(0, 60) })
        .eq('id', id)
      if (error) return friendFailed(error)
      await loadFriends()
      return true
    },
    [friendFailed, loadFriends],
  )

  /** Asks someone to be friends, by email. If they've already asked, accepts instead. */
  const addFriend = useCallback(
    async (rawEmail: string, rawName: string): Promise<boolean> => {
      const email = rawEmail.trim().toLowerCase()
      const name = rawName.trim().slice(0, 60)
      const known = friendshipsRef.current.map(toFriend(userId)).find(f => f.email === email)
      if (known?.incoming && known.status === 'pending') return answerFriend(known.id, true, name)
      if (known && known.status !== 'declined') {
        onErrorRef.current(known.status === 'accepted' ? 'You’re already friends.' : 'You’ve already asked them.')
        return false
      }
      // They turned down an earlier request; this one starts afresh.
      if (known && !known.incoming) {
        const { error } = await supabase.from('friendships').delete().eq('id', known.id)
        if (error) return friendFailed(error)
      }
      const { error } = await supabase.from('friendships').insert({ addressee_email: email, requester_alias: name })
      if (error) return friendFailed(error, /yourself/.test(error.message) ? 'That’s your own address.' : undefined)
      await loadFriends()
      return true
    },
    [userId, answerFriend, friendFailed, loadFriends],
  )

  const renameFriend = useCallback(
    async (id: string, rawName: string) => {
      const name = rawName.trim().slice(0, 60)
      const row = friendshipsRef.current.find(f => f.id === id)
      if (!row) return
      const field = row.requester_id === userId ? 'requester_alias' : 'addressee_alias'
      setFriendships(prev => prev.map(f => (f.id === id ? { ...f, [field]: name } : f)))
      const { error } = await supabase.from('friendships').update({ [field]: name }).eq('id', id)
      if (error) {
        friendFailed(error)
        loadFriends()
      }
    },
    [userId, friendFailed, loadFriends],
  )

  /** Cancels a request, or ends a friendship (which also ends sharing between the two). */
  const removeFriend = useCallback(
    async (id: string) => {
      setFriendships(prev => prev.filter(f => f.id !== id))
      const { error } = await supabase.from('friendships').delete().eq('id', id)
      if (error) {
        friendFailed(error)
        loadFriends()
      }
    },
    [friendFailed, loadFriends],
  )

  return {
    notes,
    labels,
    friends,
    loading,
    /** Writes not yet on the server. */
    pending,
    /** No connection, or writes are failing for want of one. */
    offline: !online || stalled,
    saveNote,
    showContent,
    deleteNote,
    toggleNoteLabel,
    shareNote,
    addPage,
    renameNote,
    reorder,
    createLabel,
    renameLabel,
    deleteLabel,
    addFriend,
    answerFriend,
    renameFriend,
    removeFriend,
  }
}
