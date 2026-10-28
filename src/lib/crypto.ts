/*
 * End-to-end encryption.
 *
 * Every note is sealed on the device before it's sent, so Supabase only ever holds ciphertext.
 *
 * - Each person has a key pair. The private half is kept on the server wrapped twice: once with a
 *   key stretched from their password, and once with a recovery code they keep themselves.
 * - The password never reaches Supabase as typed: sign-in uses another key stretched from it, so
 *   the server can't work out the one that unwraps the private key.
 * - Each note has its own key (its pages share it). Its owner's devices derive it from their private
 *   key; for every friend it's shared with, it's wrapped with that friend's public key.
 *
 * Only WebCrypto is used: AES-GCM for sealing, ECDH P-256 for wrapping, PBKDF2 and HKDF for stretching.
 */

const subtle = globalThis.crypto.subtle
const te = new TextEncoder()
const td = new TextDecoder()

const random = (n: number) => crypto.getRandomValues(new Uint8Array(n))

export const toBase64 = (bytes: Uint8Array) => {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s)
}
export const fromBase64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0))

const AES = { name: 'AES-GCM', length: 256 } as const
const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const

/** AES-GCM, with the iv in front of the ciphertext. */
async function encrypt(key: CryptoKey, data: Uint8Array<ArrayBuffer>): Promise<string> {
  const iv = random(12)
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, data))
  const out = new Uint8Array(iv.length + ct.length)
  out.set(iv)
  out.set(ct, iv.length)
  return toBase64(out)
}

async function decrypt(key: CryptoKey, sealed: string): Promise<Uint8Array<ArrayBuffer>> {
  const b = fromBase64(sealed)
  return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12) }, key, b.slice(12)))
}

export const seal = (key: CryptoKey, text: string) => encrypt(key, te.encode(text))
export const open = async (key: CryptoKey, sealed: string) => td.decode(await decrypt(key, sealed))

const hkdf = (info: string, salt: Uint8Array<ArrayBuffer> = new Uint8Array()) => ({
  name: 'HKDF',
  hash: 'SHA-256',
  salt,
  info: te.encode(info),
})

// ───────────────────────── Passwords ─────────────────────────

/** OWASP's figure for PBKDF2-SHA256. Takes about a second on a phone, once per sign-in. */
const PASSWORD_ROUNDS = 600_000

export interface Stretched {
  /** What Supabase is given as the password. */
  authPassword: string
  /** Unwraps the private key. Never leaves the device. */
  kek: CryptoKey
}

/**
 * Stretches a password into two unrelated keys. The salt is the email address, so it's known
 * before signing in.
 */
export async function stretch(email: string, password: string): Promise<Stretched> {
  const material = await subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveBits'])
  const bits = await subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: te.encode(`onthousels:${email.trim().toLowerCase()}`), iterations: PASSWORD_ROUNDS },
    material,
    256,
  )
  const base = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveBits', 'deriveKey'])
  const auth = await subtle.deriveBits(hkdf('auth'), base, 256)
  const kek = await subtle.deriveKey(hkdf('enc'), base, AES, false, ['encrypt', 'decrypt'])
  // The suffix satisfies any character rules set on the Supabase project; it adds no secrecy.
  return { authPassword: `${toBase64(new Uint8Array(auth))}Aa1!`, kek }
}

// ───────────────────────── Recovery codes ─────────────────────────

// Crockford's base32: no I, L, O or U, so it reads back without mix-ups.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** 160 random bits as 32 characters, in groups of four. */
export function newRecoveryCode(): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const b of random(20)) {
    value = (value << 8) | b
    bits += 8
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  return out.match(/.{4}/g)!.join('-')
}

/** Forgives case, spaces, dashes and the letters that look like digits. */
export const normalizeCode = (code: string) =>
  code
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')

/** The code is already random enough; the rounds just keep a guess from being cheap. */
async function codeKey(code: string, salt: Uint8Array<ArrayBuffer>) {
  const material = await subtle.importKey('raw', te.encode(normalizeCode(code)), 'PBKDF2', false, ['deriveKey'])
  return subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100_000 }, material, AES, false, ['encrypt', 'decrypt'])
}

// ───────────────────────── Key pairs ─────────────────────────

/** This person's key pair, as kept on the device once unlocked. */
export interface DeviceKeys {
  privateKey: CryptoKey
  publicKey: CryptoKey
  /** The public key as stored for friends to find (raw, base64). */
  publicRaw: string
  fingerprint: string
}

/** The private key as stored on the server: only openable with the password or the recovery code. */
export interface WrappedPrivate {
  priv_by_password: string
  priv_by_recovery: string
  recovery_salt: string
}

/** The public half, as stored for friends. */
export interface PublicKeyRow {
  public_key: string
  fingerprint: string
}

const fingerprintOf = async (raw: Uint8Array<ArrayBuffer>) => {
  const hash = new Uint8Array(await subtle.digest('SHA-256', raw))
  return Array.from(hash.slice(0, 16), b => b.toString(16).padStart(2, '0')).join('')
}

export const importPublic = (publicRaw: string) => subtle.importKey('raw', fromBase64(publicRaw), ECDH, true, [])

/** The private key travels as a JWK, which carries the public half too. */
async function fromJwk(jwk: JsonWebKey): Promise<DeviceKeys> {
  const privateKey = await subtle.importKey('jwk', jwk, ECDH, true, ['deriveBits'])
  const { kty, crv, x, y } = jwk
  const publicKey = await subtle.importKey('jwk', { kty, crv, x, y }, ECDH, true, [])
  const raw = new Uint8Array(await subtle.exportKey('raw', publicKey))
  return { privateKey, publicKey, publicRaw: toBase64(raw), fingerprint: await fingerprintOf(raw) }
}

const privateJwk = async (keys: DeviceKeys) => te.encode(JSON.stringify(await subtle.exportKey('jwk', keys.privateKey)))

/** Wraps the private key with a (new) password. */
export const wrapWithPassword = async (keys: DeviceKeys, kek: CryptoKey) => encrypt(kek, await privateJwk(keys))

/** A new key pair and a recovery code to show, once. */
export async function newUserKeys(kek: CryptoKey) {
  const pair = await subtle.generateKey(ECDH, true, ['deriveBits'])
  const keys = await fromJwk(await subtle.exportKey('jwk', pair.privateKey))
  const code = newRecoveryCode()
  const salt = random(16)
  const jwk = await privateJwk(keys)
  const wrapped: WrappedPrivate = {
    priv_by_password: await encrypt(kek, jwk),
    priv_by_recovery: await encrypt(await codeKey(code, salt), jwk),
    recovery_salt: toBase64(salt),
  }
  const published: PublicKeyRow = { public_key: keys.publicRaw, fingerprint: keys.fingerprint }
  return { keys, wrapped, published, code }
}

/** Throws if the password isn't the one the key was wrapped with. */
export const unlockWithPassword = async (kek: CryptoKey, row: WrappedPrivate) =>
  fromJwk(JSON.parse(td.decode(await decrypt(kek, row.priv_by_password))))

/** Throws if the code is wrong. */
export const unlockWithCode = async (code: string, row: WrappedPrivate) =>
  fromJwk(JSON.parse(td.decode(await decrypt(await codeKey(code, fromBase64(row.recovery_salt)), row.priv_by_recovery))))

// ───────────────────────── Note keys ─────────────────────────

/**
 * What this person's note keys are made from: each note's key comes from it and the note's id, so
 * all their devices arrive at the same key without having to agree on one.
 */
export async function noteKeySource(keys: DeviceKeys): Promise<CryptoKey> {
  const { d } = await subtle.exportKey('jwk', keys.privateKey)
  const secret = fromBase64(d!.replace(/-/g, '+').replace(/_/g, '/'))
  return subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey'])
}

export const deriveNoteKey = (source: CryptoKey, noteId: string) =>
  subtle.deriveKey(hkdf(`onthousels note ${noteId}`), source, AES, true, ['encrypt', 'decrypt'])

/** A one-off key from an ECDH secret, tied to the throwaway public key it was made with. */
async function wrappingKey(shared: ArrayBuffer, ephemeralRaw: Uint8Array<ArrayBuffer>) {
  const base = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey'])
  return subtle.deriveKey(hkdf('onthousels note key', ephemeralRaw), base, AES, false, ['encrypt', 'decrypt'])
}

/** Wraps a note's key so only the holder of `recipient`'s private key can open it. */
export async function wrapNoteKey(noteKey: CryptoKey, recipient: CryptoKey): Promise<string> {
  const ephemeral = await subtle.generateKey(ECDH, true, ['deriveBits'])
  const shared = await subtle.deriveBits({ name: 'ECDH', public: recipient }, ephemeral.privateKey, 256)
  const ephemeralRaw = new Uint8Array(await subtle.exportKey('raw', ephemeral.publicKey))
  const raw = new Uint8Array(await subtle.exportKey('raw', noteKey))
  return `${toBase64(ephemeralRaw)}.${await encrypt(await wrappingKey(shared, ephemeralRaw), raw)}`
}

export async function unwrapNoteKey(wrapped: string, privateKey: CryptoKey): Promise<CryptoKey> {
  const [e, sealed] = wrapped.split('.')
  const ephemeralRaw = fromBase64(e)
  const ephemeral = await subtle.importKey('raw', ephemeralRaw, ECDH, false, [])
  const shared = await subtle.deriveBits({ name: 'ECDH', public: ephemeral }, privateKey, 256)
  const raw = await decrypt(await wrappingKey(shared, ephemeralRaw), sealed)
  return subtle.importKey('raw', raw, AES, true, ['encrypt', 'decrypt'])
}
