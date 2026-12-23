import {
  doc,
  getDoc,
  onSnapshot,
  collection,
  query,
  where,
  documentId
} from 'firebase/firestore';
import { db } from './config';
import {
  callCreateOrUpdateUser,
  callUpdateUsername
} from './functionsClient';
import { type UserColorName } from '../utils/userColors';

export interface UserDocument {
  uid: string;
  username: string;
  color: UserColorName;
  currentLobbyId: string | null;
  createdAt: Date;
  updatedAt: Date;
  lastOnline: Date;
}

// The uid comes from the caller's auth token server-side
export const createOrUpdateUser = async (): Promise<void> => {
  await callCreateOrUpdateUser({});
};

export const subscribeToUser = (
  uid: string,
  callback: (user: UserDocument | null) => void
): (() => void) => {
  return onSnapshot(doc(db, 'users', uid), (docSnapshot) => {
    if (docSnapshot.exists()) {
      callback({ ...docSnapshot.data() } as UserDocument);
    } else {
      callback(null);
    }
  });
};

export const subscribeToUsers = (
  uids: string[],
  callback: (users: UserDocument[]) => void
): (() => void) => {
  if (uids.length === 0) {
    callback([]);
    return () => {};
  }

  const chunks: string[][] = [];
  for (let i = 0; i < uids.length; i += 30) {
    chunks.push(uids.slice(i, i + 30));
  }

  const results = new Map<string, UserDocument>();
  const unsubscribes: (() => void)[] = [];

  chunks.forEach((chunk) => {
    const q = query(collection(db, 'users'), where(documentId(), 'in', chunk));
    const unsub = onSnapshot(q, (snapshot) => {
      snapshot.docs.forEach(d => {
        results.set(d.id, { uid: d.id, ...d.data() } as UserDocument);
      });
      callback(Array.from(results.values()));
    }, (error) => {
      console.error('Error subscribing to users:', error);
    });
    unsubscribes.push(unsub);
  });

  return () => unsubscribes.forEach(u => u());
};

export const getUser = async (uid: string): Promise<UserDocument | null> => {
  const userSnap = await getDoc(doc(db, 'users', uid));
  if (userSnap.exists()) {
    return { ...userSnap.data() } as UserDocument;
  }
  return null;
};

// Validation is done server-side
export const updateUsername = async (username: string): Promise<void> => {
  await callUpdateUsername({ username });
};
