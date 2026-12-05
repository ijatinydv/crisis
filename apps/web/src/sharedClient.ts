import { createClient, type SupabaseClient } from '@supabase/supabase-js'

// this keeps the shared backend explicitly optional until both public project settings exist
export function sharedModeAvailable(): boolean {
  return Boolean(import.meta.env.VITE_SUPABASE_URL && import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY)
}

// this reuses the authenticated supabase client without persisting sessions beyond the browser tab
export function getSharedSupabaseClient(): SupabaseClient | null {
  // this reads only the two explicitly optional public project settings
  const url = import.meta.env.VITE_SUPABASE_URL
  // this is the browser publishable key and never a service role credential
  const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY
  if (!url || !publishableKey) return null
  return createClient(url, publishableKey, {
    auth: {
      autoRefreshToken: true,
      detectSessionInUrl: false,
      persistSession: true,
      storage: window.sessionStorage,
    },
  })
}
