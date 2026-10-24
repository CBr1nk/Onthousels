import { createClient, type SupabaseClient } from '@supabase/supabase-js'

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined
const key = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined

export const isConfigured = Boolean(url && key)

// When env vars are missing the app renders a setup screen and never touches this client.
export const supabase: SupabaseClient = isConfigured
  ? createClient(url!, key!, { auth: { flowType: 'pkce' } })
  : (null as unknown as SupabaseClient)

// A password-reset link signs the user in while the client starts up, which can be before App
// subscribes to auth events, so note it here where the listener is sure to be in place.
let recovering = false
if (isConfigured) {
  supabase.auth.onAuthStateChange(event => {
    if (event === 'PASSWORD_RECOVERY') recovering = true
  })
}
export const arrivedFromPasswordReset = () => recovering
