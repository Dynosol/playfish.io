import { onCall, HttpsError } from 'firebase-functions/v2/https';
import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { checkRateLimit } from '../rateLimiter';
import { generateUsername } from '../utils/usernameGenerator';
import { getRandomUserColor } from '../utils/userColors';
import { containsProfanity } from '../utils/profanityFilter';

const db = admin.firestore();

const corsOrigins = ['https://playfish.io', 'http://localhost:5173', 'http://localhost:3000'];

// Validation constants
export const MAX_USERNAME_LENGTH = 20;

export const createOrUpdateUser = onCall({ cors: corsOrigins, invoker: 'public' }, async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Must be authenticated');
  }

  const uid = request.auth.uid;

  // Check rate limit
  await checkRateLimit(uid, 'user:createOrUpdateUser');

  const userRef = db.collection('users').doc(uid);
  const userSnap = await userRef.get();

  if (userSnap.exists) {
    const data = userSnap.data();
    const updates: Record<string, unknown> = {
      updatedAt: FieldValue.serverTimestamp(),
      lastOnline: FieldValue.serverTimestamp()
    };
    // Migrate existing users without color
    if (!data?.color) {
      updates.color = getRandomUserColor();
    }
    await userRef.set(updates, { merge: true });
  } else {
    // create() (not set) so this can never wipe a doc that joinLobby/createLobby wrote in
    // the meantime, e.g. a first-time visitor opening an invite link.
    try {
      await userRef.create({
        uid,
        username: generateUsername(),
        color: getRandomUserColor(),
        currentLobbyId: null,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        lastOnline: FieldValue.serverTimestamp()
      });
    } catch (error) {
      if ((error as { code?: number }).code !== 6) throw error; // ALREADY_EXISTS
      await userRef.set({
        updatedAt: FieldValue.serverTimestamp(),
        lastOnline: FieldValue.serverTimestamp()
      }, { merge: true });
    }
  }

  return { success: true };
});

interface UpdateUsernameData {
  username: string;
}

export const updateUsername = onCall({ cors: corsOrigins, invoker: 'public' }, async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Must be authenticated');
  }

  const uid = request.auth.uid;
  const { username } = request.data as UpdateUsernameData;

  // Validate input
  if (!username || typeof username !== 'string') {
    throw new HttpsError('invalid-argument', 'username is required');
  }

  const trimmedUsername = username.trim();
  if (trimmedUsername.length === 0) {
    throw new HttpsError('invalid-argument', 'Username cannot be empty');
  }
  if (trimmedUsername.length > MAX_USERNAME_LENGTH) {
    throw new HttpsError('invalid-argument', `Username must be ${MAX_USERNAME_LENGTH} characters or less`);
  }
  if (containsProfanity(trimmedUsername)) {
    throw new HttpsError('invalid-argument', 'Username contains inappropriate language');
  }

  // Check rate limit
  await checkRateLimit(uid, 'user:updateUsername');

  // The rename and its history entry are written together. History lives in userLogs/{uid}, which
  // no security rule exposes (users/{uid} is readable by every signed-in user). Entries are
  // "<ms since epoch, base36>:<name>"; the first rename also records the name the user started with.
  const userRef = db.collection('users').doc(uid);
  const logRef = db.collection('userLogs').doc(uid);
  await db.runTransaction(async (transaction) => {
    const [userSnap, logSnap] = await transaction.getAll(userRef, logRef);
    const entries: string[] = [];
    const previous = userSnap.data()?.username;
    if (!logSnap.exists && typeof previous === 'string' && previous !== trimmedUsername) {
      const createdAt = (userSnap.data()?.createdAt as { toMillis?: () => number } | undefined)?.toMillis?.() ?? 0;
      entries.push(`${createdAt.toString(36)}:${previous}`);
    }
    entries.push(`${Date.now().toString(36)}:${trimmedUsername}`);

    transaction.set(userRef, {
      username: trimmedUsername,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    transaction.set(logRef, { nameLog: FieldValue.arrayUnion(...entries) }, { merge: true });
  });

  return { success: true };
});
