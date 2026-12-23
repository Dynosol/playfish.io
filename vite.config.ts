import { defineConfig, loadEnv } from 'vite'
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

// Where `pnpm dev` sends /api calls: with VITE_USE_EMULATOR=true, the local Worker (`pnpm dev:worker`,
// against the Firestore emulator from `pnpm emulators`); otherwise the live server, as local dev
// did when the API was Cloud Functions. API_PROXY_TARGET overrides either.
const apiProxyTarget = (mode: string): string => {
  const env = loadEnv(mode, process.cwd(), '')
  return env.API_PROXY_TARGET || (env.VITE_USE_EMULATOR === 'true' ? 'http://127.0.0.1:8787' : 'https://playfish.io')
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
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
    proxy: { '/api': { target: apiProxyTarget(mode), changeOrigin: true } },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: vendorChunk,
      },
    },
  },
}))
