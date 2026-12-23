import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

// Vendor code changes far less often than the app, so it gets its own long-cached chunks
// that survive app deploys.
const vendorChunk = (id: string): string | undefined => {
  if (!id.includes('/node_modules/')) return undefined;
  // Analytics (and the installations service only it uses) stays lazily loaded
  if (/\/node_modules\/(@firebase\/(analytics|installations)|firebase\/analytics)\//.test(id)) return undefined;
  if (/\/node_modules\/(@firebase|firebase)\//.test(id)) return 'firebase';
  if (/\/node_modules\/(react|react-dom|scheduler|react-router|react-router-dom)\//.test(id)) return 'react';
  return undefined;
};

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react({
      babel: {
        plugins: [['babel-plugin-react-compiler']],
      },
    }),
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    // API calls go to the Worker (worker/index.ts); run it locally with `npx wrangler dev`
    proxy: { '/api': 'http://localhost:8787' },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: vendorChunk,
      },
    },
  },
})
