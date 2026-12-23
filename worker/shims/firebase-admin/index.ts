// Stand-in for `firebase-admin` on Cloudflare Workers (see wrangler.jsonc "alias").
// Only Firestore is provided; that's all functions/src uses.
import { getFirestore, FieldValue, Timestamp, type Firestore } from '../../firestore';

// Options (credentials, project) come from the Worker's environment instead; see worker/index.ts
export const initializeApp = (...options: unknown[]): { name: string } => {
  void options;
  return { name: '[DEFAULT]' };
};

export const firestore = Object.assign((): Firestore => getFirestore(), { FieldValue, Timestamp });

export default { initializeApp, firestore };
