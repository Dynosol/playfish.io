import { initializeApp } from "firebase/app";
import {
  initializeAuth,
  connectAuthEmulator,
  indexedDBLocalPersistence,
  browserLocalPersistence,
  browserSessionPersistence,
} from 'firebase/auth';
import { initializeFirestore, connectFirestoreEmulator } from 'firebase/firestore';
import { getFunctions } from 'firebase/functions';

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
  measurementId: import.meta.env.VITE_FIREBASE_MEASUREMENT_ID
};

export const useEmulator = import.meta.env.DEV && import.meta.env.VITE_USE_EMULATOR === 'true';
export const app = initializeApp(firebaseConfig);
// Same persistence as getAuth(), minus the popup/redirect sign-in code that getAuth() bundles:
// this app only ever signs in anonymously.
export const auth = initializeAuth(app, {
  persistence: [indexedDBLocalPersistence, browserLocalPersistence, browserSessionPersistence],
});

// For isolated demo projects, sign in locally before any SDK starts using Auth.
// Existing setups can still use real sign-in with the Firestore emulator alone.
if (useEmulator && import.meta.env.VITE_AUTH_EMULATOR_PORT) {
  connectAuthEmulator(auth, `http://127.0.0.1:${Number(import.meta.env.VITE_AUTH_EMULATOR_PORT)}`, {
    disableWarnings: true,
  });
}

export const db = initializeFirestore(app, {
  experimentalForceLongPolling: useEmulator,
});
// functionsClient uses same-origin /api URLs in every mode.
export const functions = getFunctions(app);

// Connect to emulators in development
if (useEmulator) {
  const firestorePort = Number(import.meta.env.VITE_FIRESTORE_EMULATOR_PORT || 8320);
  connectFirestoreEmulator(db, '127.0.0.1', firestorePort);
}
