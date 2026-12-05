/// <reference types="vite/client" />

// this types optional public supabase settings exposed by the browser build
interface ImportMetaEnv {
  readonly VITE_SUPABASE_URL?: string
  readonly VITE_SUPABASE_PUBLISHABLE_KEY?: string
}

// this exposes vite build settings to typed frontend modules
interface ImportMeta {
  readonly env: ImportMetaEnv
}
