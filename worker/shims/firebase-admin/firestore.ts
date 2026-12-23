// Stand-in for `firebase-admin/firestore` on Cloudflare Workers (see wrangler.jsonc "alias").
export {
  FieldValue,
  Timestamp,
  Firestore,
  DocumentReference,
  CollectionReference,
  Query,
  DocumentSnapshot,
  QueryDocumentSnapshot,
  QuerySnapshot,
  Transaction,
  WriteBatch,
  FirestoreError,
  getFirestore,
  type DocumentData,
  type WriteResult,
} from '../../firestore';
