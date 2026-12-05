import { createClient, type SupabaseClient } from '@supabase/supabase-js'

// this keeps the shared backend explicitly optional until both public project settings exist
export function sharedModeAvailable(): boolean {
  return Boolean(import.meta.env.VITE_SUPABASE_URL && import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY)
}

// this reuses the authenticated supabase client without persisting sessions beyond the browser tab
export function getSharedSupabaseClient(): SupabaseClient | null {
  const url = import.meta.env.VITE_SUPABASE_URL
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
