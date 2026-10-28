import { deriveNoteKey, importPublic, noteKeySource, unwrapNoteKey, type DeviceKeys } from './crypto'
import { loadNoteKeys, saveNoteKeys } from './offline'
import { supabase } from './supabase'

/** Couldn't reach the server to look up a friend's key. Worth trying again later. */
export class Unreachable extends Error {}

// The sign-in form hands over the stretched password so the desk can unlock without asking twice.
let handoff: { email: string; kek: CryptoKey } | null = null
export const handOver = (email: string, kek: CryptoKey) => {
  handoff = { email: email.trim().toLowerCase(), kek }
}
export function takeHandoff(email: string) {
  const h = handoff
  handoff = null
  return h && h.email === email.trim().toLowerCase() ? h.kek : null
}

export interface FriendKey {
  key: CryptoKey
  fingerprint: string
}

export interface PublishedKey {
  user_id: string
  public_key: string
  fingerprint: string
}

/**
 * The keys this person's desk is sealed with: one per note, which its pages share. Their own notes'
 * keys are derived; friends' notes' keys come wrapped on their shares. Kept on the device too, so
 * notes can be written offline and sent later.
 */
export function createKeyring(userId: string, own: DeviceKeys) {
  const keys = new Map<string, CryptoKey>()
  const parents = new Map<string, string>()
  // The wrapped copy each friend's key came from, so it's only opened once.
  const wrappedFor = new Map<string, string>()
  const source = noteKeySource(own)
  const friends = new Map<string, FriendKey>()
  let saveTimer: number | undefined

  const ready = loadNoteKeys(userId)
    .then(saved => {
      if (!saved) return
      for (const [id, k] of Object.entries(saved.keys)) if (!keys.has(id)) keys.set(id, k)
      for (const [id, p] of Object.entries(saved.parents)) if (!parents.has(id)) parents.set(id, p)
    })
    .catch(console.error)

  const persist = () => {
    window.clearTimeout(saveTimer)
    saveTimer = window.setTimeout(() => {
      ready
        .then(() => saveNoteKeys(userId, { keys: Object.fromEntries(keys), parents: Object.fromEntries(parents) }))
        .catch(console.error)
    }, 300)
  }

  const root = (id: string) => parents.get(id) ?? id

  return {
    ready,
    userId,
    fingerprint: own.fingerprint,

    /** The key a note or page is sealed with, if this device has it. */
    keyFor: (id: string) => keys.get(root(id)),

    /** A page is sealed with its note's key. */
    link(pageId: string, parentId: string) {
      if (parents.get(pageId) === parentId) return
      parents.set(pageId, parentId)
      persist()
    },

    /** The key for one of this person's own notes. */
    async ensure(id: string) {
      let key = keys.get(id)
      if (!key) {
        key = await deriveNoteKey(await source, id)
        keys.set(id, key)
        persist()
      }
      return key
    },

    /** Opens a friend's note's key from the copy wrapped for this person. Null if it won't open. */
    async unwrap(id: string, wrapped: string): Promise<CryptoKey | null> {
      const known = keys.get(id)
      if (known && wrappedFor.get(id) === wrapped) return known
      try {
        const key = await unwrapNoteKey(wrapped, own.privateKey)
        keys.set(id, key)
        wrappedFor.set(id, wrapped)
        persist()
        return key
      } catch {
        return null
      }
    },

    /** Friends' published keys, as the server has them now. */
    async setFriends(rows: PublishedKey[]) {
      const found = await Promise.all(
        rows.filter(r => r.user_id !== userId).map(async r => [r.user_id, { key: await importPublic(r.public_key), fingerprint: r.fingerprint }] as const),
      )
      friends.clear()
      for (const [id, f] of found) friends.set(id, f)
    },

    friendFingerprint: (friendId: string) => friends.get(friendId)?.fingerprint,

    /** A friend's published key, or null if they haven't opened Onthousels since it encrypts. */
    async friend(friendId: string): Promise<FriendKey | null> {
      const known = friends.get(friendId)
      if (known) return known
      const { data, error } = await supabase.from('public_keys').select('public_key, fingerprint').eq('user_id', friendId).maybeSingle()
      if (error) throw new Unreachable(error.message)
      if (!data) return null
      const f = { key: await importPublic(data.public_key), fingerprint: data.fingerprint as string }
      friends.set(friendId, f)
      return f
    },
  }
}

export type Keyring = ReturnType<typeof createKeyring>
