import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// this proxy keeps the browser api path stable across local development and deployment
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:8000',
        changeOrigin: true,
        headers: { origin: 'http://localhost:8000' },
      },
    },
  },
})
