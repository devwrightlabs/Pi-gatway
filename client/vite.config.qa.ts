import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// QA override: proxy to port 3010 (since 3000 is the OpenClaw gateway in this sandbox)
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/v1': {
        target: 'http://localhost:3010',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
  },
})
