import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Vite dev server: proxies /api to admin-api container (in Docker) or localhost (in dev)
export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 5173,
    proxy: {
      '/api': {
        target: process.env.VITE_ADMIN_API_TARGET || 'http://localhost:8008',
        changeOrigin: true,
      },
      '/healthz': {
        target: process.env.VITE_ADMIN_API_TARGET || 'http://localhost:8008',
        changeOrigin: true,
      },
      '/ws': {
        target: process.env.VITE_ADMIN_API_TARGET || 'http://localhost:8008',
        ws: true,
        changeOrigin: true,
      },
    },
  },
})