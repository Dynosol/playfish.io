// firebase emulators:exec starts Auth and Firestore first and supplies their addresses.
// Give Vite and the local Worker the same project, even if .env points to production.
import { mkdir } from 'node:fs/promises';
import { createServer } from 'vite';
import { unstable_dev as startWorker } from 'wrangler';

const { GCLOUD_PROJECT: project, FIREBASE_AUTH_EMULATOR_HOST: auth, FIRESTORE_EMULATOR_HOST: db } = process.env;
if (project !== 'demo-fish' || !auth || !db) {
  throw new Error('Run pnpm dev to start the local Firebase emulators.');
}

// Wrangler expects the configured assets directory to exist even though Vite serves the UI.
await mkdir('dist', { recursive: true });
const worker = await startWorker('worker/index.ts', {
  local: true,
  port: 0,
  logLevel: 'warn',
  vars: {
    FIREBASE_PROJECT_ID: project,
    FIREBASE_AUTH_EMULATOR_HOST: auth,
    FIRESTORE_EMULATOR_HOST: db,
  },
  experimental: { watch: true, disableExperimentalWarning: true },
});

Object.assign(process.env, {
  API_PROXY_TARGET: `http://${worker.address}:${worker.port}`,
  VITE_USE_EMULATOR: 'true',
  VITE_AUTH_EMULATOR_PORT: new URL(`http://${auth}`).port,
  VITE_FIRESTORE_EMULATOR_PORT: new URL(`http://${db}`).port,
  VITE_FIREBASE_PROJECT_ID: project,
  VITE_FIREBASE_API_KEY: 'demo-key',
  VITE_FIREBASE_AUTH_DOMAIN: `${project}.firebaseapp.com`,
  VITE_FIREBASE_APP_ID: '1:000000000000:web:abc123',
  VITE_FIREBASE_STORAGE_BUCKET: '',
  VITE_FIREBASE_MESSAGING_SENDER_ID: '',
  VITE_FIREBASE_MEASUREMENT_ID: '',
});

let vite;
try {
  vite = await createServer({ server: { port: 5173, strictPort: true } });
  await vite.listen();
  console.log('Fish is running locally. Games are discarded when you stop the server.');
  vite.printUrls();
  await new Promise(resolve => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
    worker.waitUntilExit().then(resolve);
  });
} finally {
  await Promise.all([vite?.close(), worker.stop()]);
}
