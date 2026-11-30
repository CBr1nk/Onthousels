import { useEffect, useState } from 'react'
import { isAuthRetryableFetchError, type Session, type User } from '@supabase/supabase-js'
import { Home } from './components/Home'
import { KeyGate } from './components/Keys'
import { Login, SetPassword, SetupNeeded } from './components/Login'
import { useTheme } from './hooks/useTheme'
import { recallUser, rememberUser } from './lib/offline'
import { arrivedFromPasswordReset, isConfigured, supabase } from './lib/supabase'

// A sign-in, confirmation or password-reset link from an email brings its code along in the address.
const arrivedByLink = /[?&#](code|access_token|error)=/.test(window.location.search + window.location.hash)

export default function App() {
  const { theme, toggle } = useTheme()
  const [session, setSession] = useState<Session | null | undefined>(undefined)
  // Who was signed in last. The desk opens for them straight away, from this device's copy, rather
  // than waiting on the server to refresh their session (which on a poor connection can take a
  // good while); and it stays open on it while that can't be done for want of a connection.
  // (Not when arriving from an emailed link, which is signing someone in.)
  const [offlineUser, setOfflineUser] = useState<User | null>(() => (arrivedByLink ? null : recallUser()))
  // Signed in through a password-reset link, and still to choose the new password.
  const [resetting, setResetting] = useState(false)

  useEffect(() => {
    if (!isConfigured) return
    supabase.auth.getSession().then(({ data, error }) => {
      // Signed out (or the session has lapsed) rather than merely out of reach: to the sign-in page.
      if (!data.session && !((error && isAuthRetryableFetchError(error)) || !navigator.onLine)) setOfflineUser(null)
      setSession(data.session)
      // getSession waits for the client to start up, so a reset link has been handled by now.
      if (data.session && arrivedFromPasswordReset()) setResetting(true)
    })
    const { data } = supabase.auth.onAuthStateChange((event, s) => {
      setSession(s)
      if (event === 'PASSWORD_RECOVERY') setResetting(true)
      else if (event === 'SIGNED_OUT') setResetting(false)
      if (s) {
        rememberUser(s.user)
        setOfflineUser(null)
      } else if (event === 'SIGNED_OUT') {
        setOfflineUser(null)
      }
    })
    return () => data.subscription.unsubscribe()
  }, [])

  if (!isConfigured) return <SetupNeeded />
  const user = session?.user ?? offlineUser
  if (session === undefined && !user) return null // brief: restoring the session from storage
  if (!user) return <Login />
  if (resetting && session) return <SetPassword user={session.user} onDone={() => setResetting(false)} />
  // Keyed by user so signing in as someone else starts from a clean slate.
  return (
    <KeyGate key={user.id} user={user}>
      {keyring => <Home user={user} keyring={keyring} theme={theme} onToggleTheme={toggle} />}
    </KeyGate>
  )
}
