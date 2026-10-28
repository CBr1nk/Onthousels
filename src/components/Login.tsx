import { useState, type FormEvent } from 'react'
import type { User } from '@supabase/supabase-js'
import { stretch, wrapWithPassword } from '../lib/crypto'
import { handOver } from '../lib/keyring'
import { loadDeviceKeys } from '../lib/offline'
import { supabase } from '../lib/supabase'

type Mode = 'signin' | 'signup' | 'forgot'

// BASE_URL keeps the /Onthousels/ path GitHub Pages serves the app from.
const appUrl = () => window.location.origin + import.meta.env.BASE_URL

/**
 * Signs in with the password stretched (see lib/crypto.ts), so Supabase never sees it as typed,
 * and hands the key it unwraps to the desk. An account made before notes were encrypted still has
 * the typed password on the server; it's swapped for the stretched one here.
 */
export async function signIn(email: string, password: string) {
  const { authPassword, kek } = await stretch(email, password)
  // Before signing in: the desk opens the moment the session arrives.
  handOver(email, kek)
  let { error } = await supabase.auth.signInWithPassword({ email, password: authPassword })
  if (error?.message === 'Invalid login credentials') {
    const legacy = await supabase.auth.signInWithPassword({ email, password })
    if (!legacy.error) {
      error = null
      const { error: e } = await supabase.auth.updateUser({ password: authPassword })
      // It's tried again at the next sign-in.
      if (e) console.error(e)
    }
  }
  return { error, kek }
}

export const signInError = (message: string) =>
  message === 'Invalid login credentials' ? 'That email and password don’t match.' : message

export function Login() {
  const [mode, setMode] = useState<Mode>('signin')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    setNotice(null)
    if (mode === 'signin') {
      const { error } = await signIn(email, password)
      if (error) setError(signInError(error.message))
    } else if (mode === 'forgot') {
      const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: appUrl() })
      if (error) setError(error.message)
      // The same message whether or not the account exists, so the form can't be used to probe for emails.
      // PKCE ties the link to this browser, which holds the matching code verifier.
      else setNotice('If there’s an account for that email, a link to choose a new password is on its way. Open it in this browser.')
    } else {
      const { authPassword, kek } = await stretch(email, password)
      handOver(email, kek)
      const { data, error } = await supabase.auth.signUp({
        email,
        password: authPassword,
        options: { emailRedirectTo: appUrl() },
      })
      if (error) setError(error.message === 'User already registered' ? 'There’s already an account with that email.' : error.message)
      // With email confirmation on, Supabase returns no session until the link is followed.
      else if (!data.session) setNotice('Check your inbox for a link to confirm your email, then sign in.')
    }
    setBusy(false)
  }

  const switchMode = (next: Mode) => {
    setMode(next)
    setError(null)
    setNotice(null)
  }

  return (
    <main className="welcome">
      <div className="welcome-card paper tone-0">
        <h1 className="brand-big">Onthousels</h1>
        <p className="welcome-line">A quiet place for the things you want to keep.</p>

        <form className="login-form" onSubmit={submit}>
          <label className="field">
            <span>Email</span>
            <input
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={e => setEmail(e.target.value)}
            />
          </label>
          {mode !== 'forgot' && (
            <label className="field">
              <span>Password</span>
              <input
                type="password"
                autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
                required
                minLength={6}
                value={password}
                onChange={e => setPassword(e.target.value)}
              />
            </label>
          )}
          {mode === 'signin' && (
            <button type="button" className="link-btn forgot-link" onClick={() => switchMode('forgot')}>
              Forgot password?
            </button>
          )}
          <button type="submit" className="btn-primary" disabled={busy}>
            {busy ? 'One moment…' : mode === 'signin' ? 'Sign in' : mode === 'signup' ? 'Create account' : 'Send reset link'}
          </button>
        </form>

        {error && (
          <p className="welcome-error" role="alert">
            {error}
          </p>
        )}
        {notice && (
          <p className="welcome-notice" role="status">
            {notice}
          </p>
        )}

        <p className="welcome-switch">
          {mode === 'signin' ? 'New here?' : mode === 'signup' ? 'Already have an account?' : 'Remembered it?'}{' '}
          <button type="button" className="link-btn" onClick={() => switchMode(mode === 'signin' ? 'signup' : 'signin')}>
            {mode === 'signin' ? 'Create an account' : 'Sign in'}
          </button>
        </p>
      </div>
    </main>
  )
}

/**
 * Shown after following a password-reset link: the link signs the user in, and this sets the new
 * password. The key that opens their notes is wrapped with the new one too: straight away on a
 * device that still has it, otherwise once they enter their recovery code.
 */
export function SetPassword({ user, onDone }: { user: User; onDone: () => void }) {
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    const email = user.email ?? ''
    const { authPassword, kek } = await stretch(email, password)
    const { error } = await supabase.auth.updateUser({ password: authPassword })
    // (Trying again after the key failed to save: the password is already in.)
    if (error && error.code !== 'same_password') {
      setBusy(false)
      return setError(error.message)
    }
    // (Unless they were replaced on another device since: then this copy is no use.)
    const keys = await loadDeviceKeys(user.id).catch(() => undefined)
    const published = keys && (await supabase.from('public_keys').select('fingerprint').eq('user_id', user.id).maybeSingle()).data
    if (keys && published?.fingerprint === keys.fingerprint) {
      const { error } = await supabase
        .from('user_keys')
        .update({ priv_by_password: await wrapWithPassword(keys, kek) })
        .eq('user_id', user.id)
      if (error) {
        console.error(error)
        setBusy(false)
        return setError('Your password is saved, but this device couldn’t update the key to your notes. Check your connection and try again.')
      }
    } else {
      handOver(email, kek)
    }
    setBusy(false)
    onDone()
  }

  return (
    <main className="welcome">
      <div className="welcome-card paper tone-0">
        <h1 className="brand-big">Onthousels</h1>
        <p className="welcome-line">Choose a new password.</p>

        <form className="login-form" onSubmit={submit}>
          <label className="field">
            <span>New password</span>
            <input
              type="password"
              autoComplete="new-password"
              required
              minLength={6}
              autoFocus
              value={password}
              onChange={e => setPassword(e.target.value)}
            />
          </label>
          <button type="submit" className="btn-primary" disabled={busy}>
            {busy ? 'One moment…' : 'Save password'}
          </button>
        </form>

        {error && (
          <p className="welcome-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </main>
  )
}

export function SetupNeeded() {
  return (
    <main className="welcome">
      <div className="welcome-card paper tone-0">
        <h1 className="brand-big">Almost there</h1>
        <p className="welcome-line">
          Copy <code>.env.example</code> to <code>.env.local</code>, add your Supabase URL and anon key, then restart the dev server.
        </p>
      </div>
    </main>
  )
}
