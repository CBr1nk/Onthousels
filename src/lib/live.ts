import type { RealtimeChannel } from '@supabase/supabase-js'
import type { JSONContent } from '@tiptap/react'
import * as Y from 'yjs'
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness'
import { bodyOf, meta, REMOTE, seed, titleText, writeBody, type NoteState, type Person } from './collab'
import { supabase } from './supabase'

/*
 * Notes being worked on together, live.
 *
 * Each note open on this device (in the editor, or for a moment while an item is ticked on the
 * desk) has one shared document here, however many parts of the app are using it. For a note
 * shared with friends, the document is kept in step with everyone else who has it open, over a
 * private Realtime channel ("note:<id>").
 *
 * Whoever opens the note first builds the document from the saved note. Anyone joining later takes
 * the document from someone already there rather than building their own: two documents built
 * separately from different saves would each bring a copy of the text. So joining goes:
 *  - someone there has the document: ask them for it (and keep asking a little while);
 *  - others there are only joining too: whoever's first by id builds it, the rest wait for them;
 *  - nobody there (or no connection): build it from the saved note.
 * Everyone says in their presence whether they have the document yet, and whether they're editing
 * (rather than just ticking something on the desk), which is what "is here" shows.
 */

/** How long to wait for the channel to open before going it alone. */
const CHANNEL_PATIENCE = 6000
/** How long, once in, to wait for a friend's copy before going it alone. */
const JOIN_PATIENCE = 8000
/** How often to ask again while waiting. */
const ASK_EVERY = 1500
/** How long a shared note's document is kept after it's put down, in case it's picked up again. */
const LINGER = 10000

interface Presence extends Person {
  ready?: boolean
  editing?: boolean
}

export interface LiveOptions {
  /** Shared with friends (or a friend's), so it's kept in step with them. */
  shared: boolean
  me: Person
  /** The note as saved, to build the document from if nobody has it open. */
  saved: () => NoteState
}

export interface LiveSnapshot {
  /** The document holds the note (built from the save, or taken from a friend). */
  ready: boolean
  /** Friends editing it right now. */
  peers: Person[]
}

const toBase64 = (bytes: Uint8Array) => {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s)
}
const fromBase64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0))

const registry = new Map<string, LiveNote>()

export class LiveNote {
  readonly doc = new Y.Doc()
  readonly awareness = new Awareness(this.doc)
  private snapshot: LiveSnapshot = { ready: false, peers: [] }
  private listeners = new Set<() => void>()
  private waiting: (() => void)[] = []
  private holds = 0
  private editors = 0
  private expiry: number | undefined
  private link: Link | null = null
  private gone = false

  constructor(
    readonly id: string,
    private options: LiveOptions,
  ) {
    // A note nobody else has is built from the save straight away.
    if (!options.shared) this.build()
  }

  get ready() {
    return this.snapshot.ready
  }
  get editing() {
    return this.editors > 0
  }
  get held() {
    return this.holds > 0
  }
  get me() {
    return this.options.me
  }

  getSnapshot = () => this.snapshot
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => void this.listeners.delete(fn)
  }

  /** Resolves once the document holds the note. */
  whenReady(): Promise<void> {
    return this.ready ? Promise.resolve() : new Promise(resolve => this.waiting.push(resolve))
  }

  /** The note as the document has it now. */
  state(): NoteState | null {
    const mode = meta(this.doc).get('mode')
    const content = mode && bodyOf(this.doc, mode)
    return mode && content ? { title: titleText(this.doc).toString(), content, mode } : null
  }

  /** Takes hold of it (connecting if it's shared). Returns a function that lets go. */
  hold(options: LiveOptions, editing = false): () => void {
    window.clearTimeout(this.expiry)
    this.holds++
    if (editing) this.editors++
    this.options = options
    this.connect()
    this.link?.announce()
    let held = true
    return () => {
      if (!held) return
      held = false
      this.holds--
      if (editing) {
        this.editors--
        // Nobody's caret here any more.
        if (!this.editors) this.awareness.setLocalState({})
        this.link?.announce()
      }
      if (!this.holds) this.expireIn(this.options.shared ? LINGER : 0)
    }
  }

  /** Brings the options up to date (e.g. the note was just shared, so it connects). */
  configure(options: LiveOptions) {
    this.options = options
    if (this.holds) this.connect()
  }

  /** Builds the document from the saved note, if it doesn't hold the note yet. */
  build() {
    if (this.ready || this.gone) return
    seed(this.doc, this.options.saved())
    this.markReady()
  }

  markReady() {
    if (this.ready) return
    this.update({ ready: true })
    for (const resolve of this.waiting.splice(0)) resolve()
    this.link?.announce()
  }

  setPeers(peers: Person[]) {
    const same = peers.length === this.snapshot.peers.length && peers.every((p, i) => p.userId === this.snapshot.peers[i].userId && p.name === this.snapshot.peers[i].name)
    if (!same) this.update({ peers })
  }

  private update(change: Partial<LiveSnapshot>) {
    this.snapshot = { ...this.snapshot, ...change }
    for (const fn of this.listeners) fn()
  }

  private connect() {
    if (this.options.shared && !this.link) this.link = join(this)
    if (!this.options.shared) {
      this.link?.leave()
      this.link = null
      this.build()
    }
  }

  expireIn(ms: number) {
    window.clearTimeout(this.expiry)
    this.expiry = window.setTimeout(() => {
      if (this.holds) return
      this.gone = true
      registry.delete(this.id)
      this.link?.leave()
      this.link = null
      this.awareness.destroy()
      this.doc.destroy()
    }, ms)
  }
}

/**
 * The live document for a note, made if there isn't one. Taking hold of it (`hold`) is what
 * connects it and keeps it; one nobody takes hold of is let go after a while.
 */
export function liveNote(id: string, options: LiveOptions): LiveNote {
  let note = registry.get(id)
  if (!note) {
    note = new LiveNote(id, options)
    registry.set(id, note)
  }
  // Kept a while at least, for whoever asked to take hold of it.
  if (!note.held) note.expireIn(LINGER)
  return note
}

/**
 * Changes a checklist through its live document, so friends with it open see the change, and it
 * isn't lost to their next save (or theirs to this one). `change` gets the checklist as it is now
 * and returns it changed, or null to leave it. Returns the note as it then stands, to be saved;
 * null if nothing changed (it's no longer a checklist, or `change` declined).
 */
export async function changeChecklist(id: string, options: LiveOptions, change: (content: JSONContent) => JSONContent | null) {
  const note = liveNote(id, options)
  const letGo = note.hold(options)
  try {
    await note.whenReady()
    if (meta(note.doc).get('mode') !== 'checklist') return null
    const current = bodyOf(note.doc, 'checklist')
    const next = current && change(current)
    if (!next) return null
    writeBody(note.doc, 'checklist', next, false)
    return note.state()
  } finally {
    letGo()
  }
}

interface Link {
  /** Updates this device's presence (whether it has the document, whether it's editing). */
  announce: () => void
  leave: () => void
}

/** Opens the note's channel and keeps the document in step over it. */
function join(note: LiveNote): Link {
  const { doc, awareness } = note
  const key = String(doc.clientID)
  let channel: RealtimeChannel | null = null
  let subscribed = false
  let left = false
  let patience: number | undefined
  let again: number | undefined

  const send = (event: string, payload: Record<string, unknown>) => {
    if (subscribed) channel?.send({ type: 'broadcast', event, payload }).catch(console.error)
  }
  const sendAwareness = (clients = [doc.clientID]) => send('awareness', { u: toBase64(encodeAwarenessUpdate(awareness, clients)) })
  // Ask whoever's there for what this copy hasn't got. `reply` stops the answer from asking back forever.
  const ask = (reply: boolean) => send('sync1', { sv: toBase64(Y.encodeStateVector(doc)), reply })

  const presence = (): Presence => ({ ...note.me, ready: note.ready, editing: note.editing })
  const announce = () => {
    if (subscribed) channel?.track(presence()).catch(console.error)
  }
  const others = () =>
    Object.entries(channel?.presenceState<Presence>() ?? {})
      .filter(([k]) => k !== key)
      .map(([k, metas]) => ({ key: Number(k), ...metas[metas.length - 1] }))

  const stopWaiting = () => {
    window.clearTimeout(patience)
    window.clearTimeout(again)
    patience = again = undefined
  }
  const goAlone = () => {
    stopWaiting()
    if (!left) note.build()
  }
  const decide = () => {
    if (left || note.ready) return
    window.clearTimeout(again)
    patience ??= window.setTimeout(goAlone, JOIN_PATIENCE)
    const there = others()
    // (Someone who doesn't say either way is on an older version of the app: ask them too.)
    if (there.some(p => p.ready !== false)) {
      ask(false)
      again = window.setTimeout(decide, ASK_EVERY)
    } else if (there.every(p => p.key > doc.clientID)) {
      // Nobody else, or only others joining too, and this one's first: build it for everyone.
      goAlone()
    }
    // Otherwise someone joining at the same time will build it; wait to hear they have.
  }

  const onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin !== REMOTE) send('update', { u: toBase64(update) })
  }
  const onAwareness = ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
    if (origin === 'local') sendAwareness([...added, ...updated, ...removed])
  }
  doc.on('update', onUpdate)
  awareness.on('update', onAwareness)

  // Offline, or the channel won't open: carry on alone, saving the usual way.
  let opening: number | undefined = window.setTimeout(goAlone, navigator.onLine ? CHANNEL_PATIENCE : 0)

  const topic = `note:${note.id}`
  const open = async () => {
    await supabase.realtime.setAuth().catch(console.error)
    // The same note's channel from a moment ago may still be closing; it can't be joined twice.
    const stale = supabase.getChannels().find(c => c.topic === `realtime:${topic}`)
    if (stale) await supabase.removeChannel(stale).catch(console.error)
    if (left) return
    const ch = supabase.channel(topic, { config: { private: true, presence: { key } } })
    channel = ch
    ch.on('broadcast', { event: 'sync1' }, ({ payload }) => {
      // Without the document yet, this copy would be no help to anyone.
      if (!note.ready) return
      send('sync2', { u: toBase64(Y.encodeStateAsUpdate(doc, fromBase64(payload.sv))) })
      sendAwareness()
      if (!payload.reply) ask(true)
    })
      .on('broadcast', { event: 'sync2' }, ({ payload }) => {
        Y.applyUpdate(doc, fromBase64(payload.u), REMOTE)
        if (!note.ready) {
          stopWaiting()
          note.markReady()
        }
      })
      .on('broadcast', { event: 'update' }, ({ payload }) => Y.applyUpdate(doc, fromBase64(payload.u), REMOTE))
      .on('broadcast', { event: 'awareness' }, ({ payload }) => applyAwarenessUpdate(awareness, fromBase64(payload.u), REMOTE))
      .on('presence', { event: 'sync' }, () => {
        const people = new Map<string, Person>()
        for (const p of others()) if (p.editing && p.userId !== note.me.userId) people.set(p.userId, { userId: p.userId, name: p.name })
        note.setPeers([...people.values()])
        decide()
      })
      .on('presence', { event: 'leave' }, ({ key: gone }) => removeAwarenessStates(awareness, [Number(gone)], REMOTE))
      .subscribe(status => {
        if (status === 'SUBSCRIBED') {
          subscribed = true
          window.clearTimeout(opening)
          opening = undefined
          announce()
          if (note.ready) {
            // Already had the document (built alone, or back after a dropped connection): swap
            // whatever either side missed.
            ask(false)
            sendAwareness()
          } else {
            // Who's there arrives next (as a presence sync), and decides how to get the document.
            patience ??= window.setTimeout(goAlone, JOIN_PATIENCE)
          }
        } else {
          subscribed = false
          if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') goAlone()
        }
      })
  }
  open().catch(e => {
    console.error(e)
    goAlone()
  })

  return {
    announce,
    leave: () => {
      left = true
      subscribed = false
      stopWaiting()
      window.clearTimeout(opening)
      doc.off('update', onUpdate)
      awareness.off('update', onAwareness)
      if (channel) supabase.removeChannel(channel).catch(console.error)
      note.setPeers([])
    },
  }
}
