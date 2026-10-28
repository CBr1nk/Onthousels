import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import type { User } from '@supabase/supabase-js'
import { newUserKeys, unlockWithCode, unlockWithPassword, wrapWithPassword, type DeviceKeys, type WrappedPrivate } from '../lib/crypto'
import { createKeyring, takeHandoff, type Keyring } from '../lib/keyring'
import { loadDeviceKeys, saveDeviceKeys } from '../lib/offline'
import { supabase } from '../lib/supabase'
import { signIn, signInError } from './Login'

type Step =
  | { kind: 'opening' }
  /** Signed in, but this device doesn't hold the key yet. */
  | { kind: 'password'; error?: string }
  /** The password changed without this device: the recovery code opens the key. */
  | { kind: 'recovery'; kek: CryptoKey; row: WrappedPrivate; error?: string }
  /** New keys: show the recovery code, once. */
  | { kind: 'code'; code: string; keys: DeviceKeys }
  | { kind: 'ready'; keys: DeviceKeys }

const UNREACHABLE = 'Couldn’t reach the server. Check your connection.'

/** Keeps the desk closed until this device holds the key to it (see lib/crypto.ts). */
export function KeyGate({ user, children }: { user: User; children: (keyring: Keyring) => ReactNode }) {
  const [step, setStep] = useState<Step>({ kind: 'opening' })
  const email = user.email ?? ''

  const keep = (keys: DeviceKeys) => saveDeviceKeys(user.id, keys).catch(console.error)

  /** Makes this person's keys, or new ones in place of keys lost with the recovery code. */
  async function setUp(kek: CryptoKey, replace = false): Promise<void> {
    const { keys, wrapped, published, code } = await newUserKeys(kek)
    const row = { user_id: user.id, ...wrapped }
    const { error } = replace ? await supabase.from('user_keys').update(row).eq('user_id', user.id) : await supabase.from('user_keys').insert(row)
    // Another device set them up a moment ago.
    if (error?.code === '23505') return unlock(kek)
    if (error) return setStep({ kind: 'password', error: UNREACHABLE })
    const { error: unpublished } = await supabase.from('public_keys').upsert({ user_id: user.id, ...published })
    if (unpublished) return setStep({ kind: 'password', error: UNREACHABLE })
    await keep(keys)
    setStep({ kind: 'code', code, keys })
  }

  async function unlock(kek: CryptoKey): Promise<void> {
    const { data, error } = await supabase
      .from('user_keys')
      .select('priv_by_password, priv_by_recovery, recovery_salt')
      .eq('user_id', user.id)
      .maybeSingle()
    if (error) return setStep({ kind: 'password', error: UNREACHABLE })
    // Signing in for the first time since notes were encrypted.
    if (!data) return setUp(kek)
    try {
      const keys = await unlockWithPassword(kek, data)
      await keep(keys)
      setStep({ kind: 'ready', keys })
    } catch {
      setStep({ kind: 'recovery', kek, row: data })
    }
  }

  useEffect(() => {
    let live = true
    loadDeviceKeys(user.id)
      .catch(() => undefined)
      .then(keys => {
        if (!live) return
        if (keys) return setStep({ kind: 'ready', keys })
        const kek = takeHandoff(email)
        if (kek) unlock(kek).catch(() => setStep({ kind: 'password', error: UNREACHABLE }))
        else setStep({ kind: 'password' })
      })
    return () => {
      live = false
    }
    // Once per person: the gate is keyed by user.
  }, [])

  const keys = step.kind === 'ready' ? step.keys : null
  const keyring = useMemo(() => keys && createKeyring(user.id, keys), [keys, user.id])

  // Check the server agrees: the public key may not have gone up (setting up was cut short), or
  // the keys may have been replaced on another device, leaving this device's copy useless.
  useEffect(() => {
    if (!keys) return
    let live = true
    supabase
      .from('public_keys')
      .select('fingerprint')
      .eq('user_id', user.id)
      .maybeSingle()
      .then(({ data, error }) => {
        if (!live || error) return
        if (!data) {
          supabase
            .from('public_keys')
            .upsert({ user_id: user.id, public_key: keys.publicRaw, fingerprint: keys.fingerprint })
            .then(({ error }) => error && console.error(error))
        } else if (data.fingerprint !== keys.fingerprint) {
          setStep({ kind: 'password', error: 'Your keys were replaced on another device. Enter your password to open your notes here.' })
        }
      })
    return () => {
      live = false
    }
  }, [keys, user.id])

  if (keyring) return children(keyring)
  if (step.kind === 'opening') return null
  if (step.kind === 'code') return <ShowCode code={step.code} onDone={() => setStep({ kind: 'ready', keys: step.keys })} />
  if (step.kind === 'recovery') {
    return (
      <EnterCode
        error={step.error}
        onCode={async code => {
          let keys: DeviceKeys
          try {
            keys = await unlockWithCode(code, step.row)
          } catch {
            return setStep({ ...step, error: 'That code doesn’t match.' })
          }
          // From now on the new password opens it again.
          const { error } = await supabase
            .from('user_keys')
            .update({ priv_by_password: await wrapWithPassword(keys, step.kek) })
            .eq('user_id', user.id)
          if (error) return setStep({ ...step, error: UNREACHABLE })
          await keep(keys)
          setStep({ kind: 'ready', keys })
        }}
        onStartOver={async () => {
          const ok = window.confirm(
            'Without the recovery code your notes can’t be opened again, by anyone. Start over with an empty desk? Your old notes will be deleted. Notes friends share with you come back once they next open Onthousels.',
          )
          if (!ok) return
          const { error } = await supabase.from('notes').delete().eq('user_id', user.id).not('title_enc', 'is', null)
          if (error) return setStep({ ...step, error: UNREACHABLE })
          await setUp(step.kek, true)
        }}
      />
    )
  }
  return (
    <EnterPassword
      email={email}
      error={step.kind === 'password' ? step.error : undefined}
      onPassword={async password => {
        const { error, kek } = await signIn(email, password)
        takeHandoff(email)
        if (error) return setStep({ kind: 'password', error: signInError(error.message) })
        await unlock(kek)
      }}
    />
  )
}

function Card({ title, line, children }: { title: string; line: ReactNode; children: ReactNode }) {
  return (
    <main className="welcome">
      <div className="welcome-card paper tone-0">
        <h1 className="brand-big">{title}</h1>
        <p className="welcome-line">{line}</p>
        {children}
      </div>
    </main>
  )
}

function Problem({ error }: { error?: string }) {
  return error ? (
    <p className="welcome-error" role="alert">
      {error}
    </p>
  ) : null
}

/** Runs a form's work, keeping the button busy meanwhile. */
function useBusy() {
  const [busy, setBusy] = useState(false)
  const run = (work: () => Promise<unknown>) => async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    try {
      await work()
    } finally {
      setBusy(false)
    }
  }
  return [busy, run] as const
}

function EnterPassword({ email, error, onPassword }: { email: string; error?: string; onPassword: (password: string) => Promise<unknown> }) {
  const [password, setPassword] = useState('')
  const [busy, run] = useBusy()
  return (
    <Card title="Onthousels" line="Your notes are encrypted. Enter your password to open them on this device.">
      <form className="login-form" onSubmit={run(() => onPassword(password))}>
        <input type="email" autoComplete="username" value={email} readOnly hidden />
        <label className="field">
          <span>Password</span>
          <input type="password" autoComplete="current-password" required autoFocus value={password} onChange={e => setPassword(e.target.value)} />
        </label>
        <button type="submit" className="btn-primary" disabled={busy}>
          {busy ? 'One moment…' : 'Open my notes'}
        </button>
      </form>
      <Problem error={error} />
      <p className="welcome-switch">
        Not you?{' '}
        <button type="button" className="link-btn" onClick={() => supabase.auth.signOut()}>
          Sign out
        </button>
      </p>
    </Card>
  )
}

function EnterCode({ error, onCode, onStartOver }: { error?: string; onCode: (code: string) => Promise<unknown>; onStartOver: () => Promise<unknown> }) {
  const [code, setCode] = useState('')
  const [busy, run] = useBusy()
  return (
    <Card title="Recovery code" line="Your password changed, so this device needs your recovery code to open your notes.">
      <form className="login-form" onSubmit={run(() => onCode(code))}>
        <label className="field">
          <span>Recovery code</span>
          <input autoComplete="off" spellCheck={false} required autoFocus value={code} onChange={e => setCode(e.target.value)} />
        </label>
        <button type="submit" className="btn-primary" disabled={busy}>
          {busy ? 'One moment…' : 'Open my notes'}
        </button>
      </form>
      <Problem error={error} />
      <p className="welcome-switch">
        Lost it?{' '}
        <button type="button" className="link-btn" disabled={busy} onClick={() => onStartOver()}>
          Start over
        </button>
      </p>
    </Card>
  )
}

function ShowCode({ code, onDone }: { code: string; onDone: () => void }) {
  const [saved, setSaved] = useState(false)
  const [copied, setCopied] = useState(false)
  const copy = () =>
    navigator.clipboard
      .writeText(code)
      .then(() => setCopied(true))
      .catch(() => {})
  return (
    <Card
      title="Recovery code"
      line="Your notes are encrypted, so only you and the friends you share with can read them. If you forget your password, this code is the only way back in."
    >
      <div className="login-form">
        <p className="recovery-code">{code.replace(/-/g, ' ')}</p>
        <button type="button" className="link-btn" onClick={copy}>
          {copied ? 'Copied' : 'Copy'}
        </button>
        <label className="saved-check">
          <input type="checkbox" checked={saved} onChange={e => setSaved(e.target.checked)} />
          I’ve kept it somewhere safe, like a password manager.
        </label>
        <button type="button" className="btn-primary" disabled={!saved} onClick={onDone}>
          Open my notes
        </button>
      </div>
    </Card>
  )
}
