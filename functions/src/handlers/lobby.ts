import { onCall, HttpsError, type CallableRequest } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import * as admin from 'firebase-admin';
import { FieldValue, type DocumentSnapshot, type Transaction } from 'firebase-admin/firestore';
import { randomUUID } from 'crypto';
import { isBotLevel, type BotLevel } from '../bots';
import { arrangeSeats, type BotRoster } from '../shared/seats';
import { checkRateLimit } from '../rateLimiter';
import { archiveGameById, createGameInTransaction, getGameOptions, MIN_PLAYERS } from './game';
import { generateUsername } from '../utils/usernameGenerator';
import { getRandomUserColor } from '../utils/userColors';
import { containsProfanity } from '../utils/profanityFilter';
import { lobbyLogger } from '../utils/gameLog';
import { lobbyActivityFields, LOBBY_STALE_AFTER_MS, LOBBY_EXPIRE_AFTER_MS } from '../utils/lobbyActivity';

const db = admin.firestore();

const corsOrigins = ['https://playfish.io', 'http://localhost:5173', 'http://localhost:3000'];
const callableOptions = { cors: corsOrigins, invoker: 'public' as const };

// Validation constants
export const MAX_LOBBY_NAME_LENGTH = 30;
// Two equal teams: 2v2, 3v3 or 4v4
const ALLOWED_MAX_PLAYERS = [4, 6, 8];
const DECLARATION_MODES = ['own-turn', 'team-turn', 'anytime'] as const;
const BOT_NAMES = ['Guppy', 'Bubbles', 'Finley', 'Kipper', 'Minnow', 'Puffer', 'Mahi', 'Splash', 'Coral', 'Blenny', 'Sardine', 'Tango'];

interface Lobby {
  id: string;
  uuid: string;
  name: string;
  players: string[];
  teams: { [playerId: string]: 0 | 1 | null };
  bots?: BotRoster;
  maxPlayers: number;
  status: 'waiting' | 'playing' | 'finished';
  createdBy: string;
  createdAt: Date;
  onGoingGame: string | null;
  historicalScores: { 0: number; 1: number };
  lastActivityAt?: number;
  stale?: boolean;
  isPrivate?: boolean;
  challengeMode?: boolean;
  bluffQuestions?: boolean;
  declarationMode?: 'own-turn' | 'team-turn' | 'anytime';
  harshDeclarations?: boolean;
  highSuitsDouble?: boolean;
  log?: string[]; // compact event log (see utils/gameLog.ts)
  logUsers?: string[]; // uids the log refers to by index
  logT0?: number;
}

// Bots occupy real seats but have no account, lobby pointer or host privileges.
const humans = (lobby: Lobby): string[] =>
  (lobby.players ?? []).filter(id => !Object.hasOwn(lobby.bots ?? {}, id));

// Same layout as the team panel: reserve pinned rows, then fill gaps in
// roster order. A stale click must never displace someone who got there first.
const openSlots = (lobby: Lobby, team: 0 | 1): number[] => {
  const members = lobby.players.filter(id => lobby.teams[id] === team);
  return arrangeSeats(members, lobby.bots, lobby.maxPlayers / 2)
    .flatMap((id, index) => id === null ? [index] : []);
};

const pickBotName = async (transaction: Transaction, lobby: Lobby): Promise<string> => {
  const people = await transaction.getAll(...humans(lobby).map(id => db.collection('users').doc(id)));
  const names = [...Object.values(lobby.bots ?? {}).map(bot => bot.name),
    ...people.map(snap => String(snap.data()?.username ?? ''))];
  const used = new Set(names.map(name => name.trim().toLowerCase()));
  // At most seven seats are taken when a bot is added.
  const choices = BOT_NAMES.filter(name => !used.has(name.toLowerCase()));
  return choices[Math.floor(Math.random() * choices.length)];
};

// Word lists for lobby ID generation
const adjectives = ['red', 'blue', 'green', 'gold', 'swift', 'calm', 'bold', 'wise'];
const nouns = ['fox', 'owl', 'wolf', 'bear', 'hawk', 'deer', 'lion', 'eagle'];

const generateLobbyId = (): string => {
  const adj = adjectives[Math.floor(Math.random() * adjectives.length)];
  const noun = nouns[Math.floor(Math.random() * nouns.length)];
  const num = Math.floor(Math.random() * 100);
  return `${adj}-${noun}-${num}`;
};

const requireAuth = (request: CallableRequest): string => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Must be authenticated');
  }
  return request.auth.uid;
};

const requireString = (value: unknown, name: string): string => {
  if (!value || typeof value !== 'string') {
    throw new HttpsError('invalid-argument', `${name} is required`);
  }
  return value;
};

// Points the user at `lobbyId` inside the caller's transaction, creating their profile if it's
// missing (the user doc must have been read in the same transaction).
const setUserLobbyInTransaction = (
  transaction: Transaction,
  uid: string,
  userSnap: DocumentSnapshot,
  lobbyId: string | null
): void => {
  const userRef = db.collection('users').doc(uid);
  if (!userSnap.exists || !userSnap.data()?.username) {
    transaction.set(userRef, {
      uid,
      username: generateUsername(),
      color: getRandomUserColor(),
      currentLobbyId: lobbyId,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      lastOnline: FieldValue.serverTimestamp()
    }, { merge: true });
  } else {
    transaction.set(userRef, {
      currentLobbyId: lobbyId,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
  }
};

// Records the lobby in deletedLobbies and removes it, inside the caller's transaction.
// Lobby ids get reused, so the archive is keyed by id + uuid to keep every lobby's history.
const archiveLobbyInTransaction = (transaction: Transaction, lobbyId: string, lobbyData: Lobby): void => {
  transaction.set(db.collection('deletedLobbies').doc(`${lobbyId}_${lobbyData.uuid || Date.now()}`), {
    ...lobbyData,
    lobbyId,
    deletedAt: FieldValue.serverTimestamp()
  });
  transaction.delete(db.collection('lobbies').doc(lobbyId));
};

// After a lobby is gone: archive its game. Its chat is kept for the record (messages carry the
// lobby's uuid, and a later lobby reusing the id only shows messages sent after it was created).
const cleanupDeletedLobby = async (_lobbyId: string, onGoingGame: string | null): Promise<void> => {
  if (onGoingGame) {
    await archiveGameById(onGoingGame);
  }
};

// Archives a lobby the caller read earlier (e.g. the expiry job). Re-reads it in the transaction
// and leaves it alone if anything happened since that snapshot. Returns whether it was archived.
export const moveLobbyToDeleted = async (lobbyId: string, lobbyData: Lobby): Promise<boolean> => {
  const lobbyRef = db.collection('lobbies').doc(lobbyId);
  const archived = await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(lobbyRef);
    if (!snap.exists) return null;
    const current = snap.data() as Lobby;
    const unchanged = current.lastActivityAt === lobbyData.lastActivityAt &&
      current.status === lobbyData.status &&
      current.onGoingGame === lobbyData.onGoingGame &&
      current.players.length === lobbyData.players.length;
    if (!unchanged) return null;
    archiveLobbyInTransaction(transaction, lobbyId, current);
    return current;
  });
  if (!archived) return false;
  await cleanupDeletedLobby(lobbyId, archived.onGoingGame);
  return true;
};

// Throws if the player is still playing an unfinished game in this lobby.
const assertNotInRunningGame = async (transaction: Transaction, lobby: Lobby, userId: string): Promise<void> => {
  if (lobby.status !== 'playing' || !lobby.onGoingGame) return;
  const gameSnap = await transaction.get(db.collection('games').doc(lobby.onGoingGame));
  const game = gameSnap.data();
  if (gameSnap.exists && !game?.gameOver && (game?.players as string[] | undefined)?.includes(userId)) {
    throw new HttpsError('failed-precondition', 'Finish or leave your current game first');
  }
};

type ArchivedLobby = { lobbyId: string; onGoingGame: string | null } | null;

// Reads what's needed to take `userId` out of `lobbyId` (reads only: call before any writes) and
// returns the step that does it: passes host on, or archives the lobby once it's empty. Throws if
// they're still playing an unfinished game there.
const planLeaveLobby = async (
  transaction: Transaction,
  userId: string,
  lobbyId: string
): Promise<() => ArchivedLobby> => {
  const lobbyRef = db.collection('lobbies').doc(lobbyId);
  const lobbySnap = await transaction.get(lobbyRef);
  if (!lobbySnap.exists) return () => null;

  const lobbyData = lobbySnap.data() as Lobby;
  if (!lobbyData.players.includes(userId)) return () => null;

  await assertNotInRunningGame(transaction, lobbyData, userId);

  return () => {
    const lobbyLog = lobbyLogger(lobbyData);
    lobbyLog.add('Q', lobbyLog.ref(userId));
    const remainingPlayers = lobbyData.players.filter(playerId => playerId !== userId);
    const successor = humans(lobbyData).find(id => id !== userId);
    if (!successor) {
      archiveLobbyInTransaction(transaction, lobbyId, { ...lobbyData, ...lobbyLog.fields() });
      return { lobbyId, onGoingGame: lobbyData.onGoingGame };
    }

    const newHost = lobbyData.createdBy === userId ? successor : null;
    if (newHost) lobbyLog.add('H', lobbyLog.ref(newHost));
    const updatedTeams = { ...lobbyData.teams };
    delete updatedTeams[userId];
    transaction.update(lobbyRef, {
      players: remainingPlayers,
      teams: updatedTeams,
      ...(newHost && { createdBy: newHost }),
      ...lobbyActivityFields(lobbyData.status),
      ...lobbyLog.fields()
    });
    return null;
  };
};

// Reads the user's current lobby (other than `exceptLobbyId`) so they can be taken out of it in
// the same transaction that puts them somewhere else.
const planLeaveCurrentLobby = async (
  transaction: Transaction,
  userId: string,
  userSnap: DocumentSnapshot,
  exceptLobbyId?: string
): Promise<() => ArchivedLobby> => {
  const currentLobbyId = userSnap.data()?.currentLobbyId;
  if (!currentLobbyId || typeof currentLobbyId !== 'string' || currentLobbyId === exceptLobbyId) {
    return () => null;
  }
  return planLeaveLobby(transaction, userId, currentLobbyId);
};

const cleanupArchived = async (archived: ArchivedLobby): Promise<void> => {
  if (archived) await cleanupDeletedLobby(archived.lobbyId, archived.onGoingGame);
};

const areTeamsEven = (lobby: Lobby): boolean => {
  let team0Count = 0;
  let team1Count = 0;

  for (const playerId of lobby.players) {
    const team = lobby.teams[playerId];
    if (team === 0) team0Count++;
    else if (team === 1) team1Count++;
  }

  const totalAssigned = team0Count + team1Count;
  return team0Count === team1Count && team0Count > 0 && totalAssigned === lobby.players.length;
};

interface CreateLobbyData {
  name?: string;
  maxPlayers: number;
  isPrivate?: boolean;
  challengeMode?: boolean;
  bluffQuestions?: boolean;
  declarationMode?: 'own-turn' | 'team-turn' | 'anytime';
  harshDeclarations?: boolean;
  highSuitsDouble?: boolean;
}

export const createLobby = onCall(callableOptions, async (request) => {
  const userId = requireAuth(request);
  const {
    name, maxPlayers, isPrivate, challengeMode, bluffQuestions, declarationMode, harshDeclarations, highSuitsDouble
  } = (request.data ?? {}) as CreateLobbyData;

  if (!ALLOWED_MAX_PLAYERS.includes(maxPlayers)) {
    throw new HttpsError('invalid-argument', 'maxPlayers must be 4, 6 or 8');
  }

  // Determine lobby name: use provided name or default to lobbyId
  let customName: string | null = null;
  if (name && typeof name === 'string' && name.trim().length > 0) {
    const trimmedName = name.trim().replace(/\s+/g, ' ');
    if (trimmedName.length > MAX_LOBBY_NAME_LENGTH) {
      throw new HttpsError('invalid-argument', `Lobby name must be ${MAX_LOBBY_NAME_LENGTH} characters or less`);
    }
    if (containsProfanity(trimmedName)) {
      throw new HttpsError('invalid-argument', 'Lobby name contains inappropriate language');
    }
    customName = trimmedName;
  }

  await checkRateLimit(userId, 'lobby:createLobby');

  const userRef = db.collection('users').doc(userId);

  // Leaving the current lobby, claiming a free id and creating the lobby happen in one
  // transaction, so a failure can't leave the user stranded between lobbies.
  const { lobbyId, archived } = await db.runTransaction(async (transaction) => {
    const userSnap = await transaction.get(userRef);
    const leaveCurrent = await planLeaveCurrentLobby(transaction, userId, userSnap);

    const candidates = [...new Set(Array.from({ length: 8 }, generateLobbyId))];
    const candidateSnaps = await transaction.getAll(...candidates.map(id => db.collection('lobbies').doc(id)));
    const freeIndex = candidateSnaps.findIndex(snap => !snap.exists);
    if (freeIndex === -1) {
      throw new HttpsError('unavailable', 'Could not find a free lobby name, please try again');
    }
    const newLobbyId = candidates[freeIndex];

    const archivedLobby = leaveCurrent();
    const lobbyLog = lobbyLogger({}, Date.now());
    lobbyLog.add('N', lobbyLog.ref(userId));
    transaction.create(db.collection('lobbies').doc(newLobbyId), {
      ...lobbyLog.fields(),
      name: customName ?? newLobbyId,
      createdBy: userId,
      maxPlayers,
      uuid: randomUUID(),
      players: [userId],
      teams: { [userId]: null },
      status: 'waiting',
      onGoingGame: null,
      historicalScores: { 0: 0, 1: 0 },
      createdAt: FieldValue.serverTimestamp(),
      ...lobbyActivityFields('waiting'),
      isPrivate: isPrivate === true,
      ...getGameOptions({
        challengeMode: challengeMode === true,
        bluffQuestions: bluffQuestions === true,
        declarationMode: DECLARATION_MODES.includes(declarationMode as typeof DECLARATION_MODES[number]) ? declarationMode : 'own-turn',
        harshDeclarations: harshDeclarations !== false,
        highSuitsDouble: highSuitsDouble === true
      })
    });
    setUserLobbyInTransaction(transaction, userId, userSnap, newLobbyId);

    return { lobbyId: newLobbyId, archived: archivedLobby };
  });

  await cleanupArchived(archived);

  return { success: true, lobbyId };
});

export const joinLobby = onCall(callableOptions, async (request) => {
  const userId = requireAuth(request);
  const lobbyId = requireString(request.data?.lobbyId, 'lobbyId');

  await checkRateLimit(userId, 'lobby:joinLobby');

  const lobbyRef = db.collection('lobbies').doc(lobbyId);
  const userRef = db.collection('users').doc(userId);

  // Leaving the previous lobby and taking the seat here happen in one transaction: nobody ends up
  // in two lobbies, and a failed join doesn't cost them their old seat.
  const archived = await db.runTransaction(async (transaction) => {
    const [lobbySnap, userSnap] = await transaction.getAll(lobbyRef, userRef);
    if (!lobbySnap.exists) {
      throw new HttpsError('not-found', 'Lobby not found');
    }

    const lobbyData = lobbySnap.data() as Lobby;
    if (lobbyData.players.includes(userId)) {
      // Already in this lobby; make sure they're pointed at it
      setUserLobbyInTransaction(transaction, userId, userSnap, lobbyId);
      return null;
    }
    if (lobbyData.status !== 'waiting') {
      throw new HttpsError('failed-precondition', 'Lobby is not accepting new players');
    }
    if (lobbyData.players.length >= lobbyData.maxPlayers) {
      throw new HttpsError('failed-precondition', 'Lobby is full');
    }

    const leaveCurrent = await planLeaveCurrentLobby(transaction, userId, userSnap, lobbyId);

    const archivedLobby = leaveCurrent();
    const lobbyLog = lobbyLogger(lobbyData);
    lobbyLog.add('J', lobbyLog.ref(userId));
    transaction.update(lobbyRef, {
      players: [...lobbyData.players, userId],
      teams: { ...lobbyData.teams, [userId]: null },
      ...lobbyActivityFields('waiting'),
      ...lobbyLog.fields()
    });
    setUserLobbyInTransaction(transaction, userId, userSnap, lobbyId);
    return archivedLobby;
  });

  await cleanupArchived(archived);

  return { success: true };
});

export const leaveLobby = onCall(callableOptions, async (request) => {
  const userId = requireAuth(request);
  const lobbyId = requireString(request.data?.lobbyId, 'lobbyId');

  await checkRateLimit(userId, 'lobby:leaveLobby');

  const userRef = db.collection('users').doc(userId);

  const archived = await db.runTransaction(async (transaction) => {
    const userSnap = await transaction.get(userRef);
    const leave = await planLeaveLobby(transaction, userId, lobbyId);

    const archivedLobby = leave();
    // Only clear the pointer if it still points here (a newer join wins)
    if (userSnap.exists && userSnap.data()?.currentLobbyId === lobbyId) {
      transaction.update(userRef, { currentLobbyId: null, updatedAt: FieldValue.serverTimestamp() });
    }
    return archivedLobby;
  });

  await cleanupArchived(archived);

  return { success: true };
});

export const deleteLobby = onCall(callableOptions, async (request) => {
  const userId = requireAuth(request);
  const lobbyId = requireString(request.data?.lobbyId, 'lobbyId');

  await checkRateLimit(userId, 'lobby:deleteLobby');

  const lobbyRef = db.collection('lobbies').doc(lobbyId);

  const deleted = await db.runTransaction(async (transaction) => {
    const lobbySnap = await transaction.get(lobbyRef);
    if (!lobbySnap.exists) {
      throw new HttpsError('not-found', 'Lobby not found');
    }

    const lobbyData = lobbySnap.data() as Lobby;
    if (lobbyData.createdBy !== userId) {
      throw new HttpsError('permission-denied', 'Only the host can delete the lobby');
    }
    if (lobbyData.status === 'playing' && lobbyData.onGoingGame) {
      const gameSnap = await transaction.get(db.collection('games').doc(lobbyData.onGoingGame));
      if (gameSnap.exists && !gameSnap.data()?.gameOver) {
        throw new HttpsError('failed-precondition', 'Return everyone to the lobby before deleting it');
      }
    }

    // Clear members' pointers in the same transaction (only those still pointing here)
    const userRefs = humans(lobbyData).map(playerId => db.collection('users').doc(playerId));
    const userSnaps = userRefs.length > 0 ? await transaction.getAll(...userRefs) : [];

    const lobbyLog = lobbyLogger(lobbyData);
    lobbyLog.add('Y', lobbyLog.ref(userId));
    archiveLobbyInTransaction(transaction, lobbyId, { ...lobbyData, ...lobbyLog.fields() });
    userSnaps.forEach((userSnap, i) => {
      if (userSnap.exists && userSnap.data()?.currentLobbyId === lobbyId) {
        transaction.update(userRefs[i], { currentLobbyId: null, updatedAt: FieldValue.serverTimestamp() });
      }
    });
    return lobbyData;
  });

  await cleanupDeletedLobby(lobbyId, deleted.onGoingGame);

  return { success: true };
});

interface ManageLobbyBotData {
  lobbyId: string;
  lobbyUuid: string;
  action: 'add' | 'remove' | 'level';
  team?: 0 | 1;
  slot?: number;
  botId?: string;
  level?: BotLevel;
}

export const manageLobbyBot = onCall(callableOptions, async (request) => {
  const userId = requireAuth(request);
  const data = (request.data ?? {}) as ManageLobbyBotData;
  const lobbyId = requireString(data.lobbyId, 'lobbyId');
  const lobbyUuid = requireString(data.lobbyUuid, 'lobbyUuid');
  const { action, team, slot } = data;
  if (lobbyId.includes('/') || !['add', 'remove', 'level'].includes(action)) {
    throw new HttpsError('invalid-argument', 'Invalid lobby or bot action');
  }
  const level = data.level === undefined && action !== 'level' ? 'medium' : data.level;
  if (!isBotLevel(level)) {
    throw new HttpsError('invalid-argument', 'Invalid bot difficulty');
  }
  const botId = action === 'add' ? `bot_${randomUUID()}` : requireString(data.botId, 'botId');
  await checkRateLimit(userId, 'lobby:manageBot');
  const lobbyRef = db.collection('lobbies').doc(lobbyId);

  await db.runTransaction(async transaction => {
    const snap = await transaction.get(lobbyRef);
    if (!snap.exists) throw new HttpsError('not-found', 'Lobby not found');
    const lobby = snap.data() as Lobby;
    if (lobby.createdBy !== userId || !humans(lobby).includes(userId)) {
      throw new HttpsError('permission-denied', 'Only the host can manage bots');
    }
    if ((lobby.uuid || lobbyId) !== lobbyUuid || lobby.status !== 'waiting' || lobby.onGoingGame) {
      throw new HttpsError('failed-precondition', 'Lobby has changed or a game is in progress');
    }

    const players = [...lobby.players];
    const teams = { ...lobby.teams };
    const bots = { ...lobby.bots };
    const log = lobbyLogger(lobby);
    const refs = log.ref(userId) + log.ref(botId);
    if (action === 'add') {
      const capacity = lobby.maxPlayers / 2;
      if ((team !== 0 && team !== 1) ||
          (slot !== undefined && (!Number.isInteger(slot) || slot < 0 || slot >= capacity))) {
        throw new HttpsError('invalid-argument', 'Choose a valid team and seat');
      }
      if (players.length >= lobby.maxPlayers) {
        throw new HttpsError('failed-precondition', 'Lobby is full');
      }
      const open = openSlots(lobby, team);
      const seat = slot ?? open[0];
      if (!open.includes(seat)) {
        throw new HttpsError('failed-precondition', 'That seat is no longer available');
      }
      const name = await pickBotName(transaction, lobby);
      players.push(botId);
      teams[botId] = team;
      bots[botId] = { name, level, slot: seat };
      log.add('B', `${refs}${team}${seat}${level}:${name}`);
    } else {
      if (!Object.hasOwn(bots, botId) || !players.includes(botId)) {
        throw new HttpsError('not-found', 'Bot is not in this lobby');
      }
      if (action === 'remove') {
        players.splice(players.indexOf(botId), 1);
        delete bots[botId];
        delete teams[botId];
        log.add('D', refs);
      } else {
        bots[botId] = { ...bots[botId], level };
        log.add('L', refs + level);
      }
    }
    transaction.update(lobbyRef, { players, teams, bots, ...lobbyActivityFields('waiting'), ...log.fields() });
  });
  return { success: true, botId };
});

interface JoinTeamData {
  lobbyId: string;
  team: 0 | 1;
}

export const joinTeam = onCall(callableOptions, async (request) => {
  const userId = requireAuth(request);
  const { lobbyId, team } = (request.data ?? {}) as JoinTeamData;

  requireString(lobbyId, 'lobbyId');
  if (team !== 0 && team !== 1) {
    throw new HttpsError('invalid-argument', 'team must be 0 or 1');
  }

  // Check rate limit
  await checkRateLimit(userId, 'lobby:joinTeam');

  const lobbyRef = db.collection('lobbies').doc(lobbyId);

  await db.runTransaction(async (transaction) => {
    const lobbySnap = await transaction.get(lobbyRef);

    if (!lobbySnap.exists) {
      throw new HttpsError('not-found', 'Lobby not found');
    }

    const lobbyData = lobbySnap.data() as Lobby;

    if (!lobbyData.players.includes(userId)) {
      throw new HttpsError('permission-denied', 'User is not in this lobby');
    }
    if (lobbyData.status !== 'waiting') {
      throw new HttpsError('failed-precondition', 'Lobby is not accepting team changes');
    }

    const lobbyLog = lobbyLogger(lobbyData);
    lobbyLog.add('T', `${lobbyLog.ref(userId)}${team}`);
    transaction.update(lobbyRef, {
      teams: { ...lobbyData.teams, [userId]: team },
      ...lobbyActivityFields('waiting'),
      ...lobbyLog.fields()
    });
  });

  return { success: true };
});

export const leaveTeam = onCall(callableOptions, async (request) => {
  const userId = requireAuth(request);
  const lobbyId = requireString(request.data?.lobbyId, 'lobbyId');

  // Check rate limit
  await checkRateLimit(userId, 'lobby:leaveTeam');

  const lobbyRef = db.collection('lobbies').doc(lobbyId);

  await db.runTransaction(async (transaction) => {
    const lobbySnap = await transaction.get(lobbyRef);

    if (!lobbySnap.exists) {
      throw new HttpsError('not-found', 'Lobby not found');
    }

    const lobbyData = lobbySnap.data() as Lobby;

    if (!lobbyData.players.includes(userId)) {
      throw new HttpsError('permission-denied', 'User is not in this lobby');
    }
    if (lobbyData.status !== 'waiting') {
      throw new HttpsError('failed-precondition', 'Lobby is not accepting team changes');
    }

    const lobbyLog = lobbyLogger(lobbyData);
    lobbyLog.add('T', `${lobbyLog.ref(userId)}-`);
    transaction.update(lobbyRef, {
      teams: { ...lobbyData.teams, [userId]: null },
      ...lobbyActivityFields('waiting'),
      ...lobbyLog.fields()
    });
  });

  return { success: true };
});

export const swapPlayerTeam = onCall(callableOptions, async (request) => {
  const userId = requireAuth(request);
  const lobbyId = requireString(request.data?.lobbyId, 'lobbyId');
  const playerId = requireString(request.data?.playerId, 'playerId');

  // Check rate limit
  await checkRateLimit(userId, 'lobby:swapPlayerTeam');

  const lobbyRef = db.collection('lobbies').doc(lobbyId);

  await db.runTransaction(async (transaction) => {
    const lobbySnap = await transaction.get(lobbyRef);

    if (!lobbySnap.exists) {
      throw new HttpsError('not-found', 'Lobby not found');
    }

    const lobbyData = lobbySnap.data() as Lobby;

    // Only host can swap other players
    if (lobbyData.createdBy !== userId && playerId !== userId) {
      throw new HttpsError('permission-denied', 'Only the host can swap other players');
    }
    if (!lobbyData.players.includes(playerId)) {
      throw new HttpsError('failed-precondition', 'Player is not in this lobby');
    }
    if (lobbyData.status !== 'waiting') {
      throw new HttpsError('failed-precondition', 'Lobby is not accepting team changes');
    }

    const currentTeam = lobbyData.teams[playerId];
    if (currentTeam === null || currentTeam === undefined) {
      throw new HttpsError('failed-precondition', 'Player must be assigned to a team before swapping');
    }

    const newTeam = currentTeam === 0 ? 1 : 0;
    const bot = lobbyData.bots?.[playerId];
    const slot = openSlots(lobbyData, newTeam)[0];
    const lobbyLog = lobbyLogger(lobbyData);
    lobbyLog.add('W', `${lobbyLog.ref(userId)}${lobbyLog.ref(playerId)}${newTeam}`);
    transaction.update(lobbyRef, {
      teams: { ...lobbyData.teams, [playerId]: newTeam },
      // The host can temporarily overfill a side while moving players.
      ...(bot && { bots: { ...lobbyData.bots, [playerId]: {
        name: bot.name, level: bot.level, ...(slot !== undefined && { slot })
      } } }),
      ...lobbyActivityFields('waiting'),
      ...lobbyLog.fields()
    });
  });

  return { success: true };
});

export const randomizeTeams = onCall(callableOptions, async (request) => {
  const userId = requireAuth(request);
  const lobbyId = requireString(request.data?.lobbyId, 'lobbyId');

  // Check rate limit
  await checkRateLimit(userId, 'lobby:randomizeTeams');

  const lobbyRef = db.collection('lobbies').doc(lobbyId);

  await db.runTransaction(async (transaction) => {
    const lobbySnap = await transaction.get(lobbyRef);

    if (!lobbySnap.exists) {
      throw new HttpsError('not-found', 'Lobby not found');
    }

    const lobbyData = lobbySnap.data() as Lobby;

    // Only host can randomize
    if (lobbyData.createdBy !== userId) {
      throw new HttpsError('permission-denied', 'Only the host can randomize teams');
    }

    if (lobbyData.status !== 'waiting') {
      throw new HttpsError('failed-precondition', 'Lobby is not accepting team changes');
    }

    const shuffledPlayers = [...lobbyData.players];
    for (let i = shuffledPlayers.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffledPlayers[i], shuffledPlayers[j]] = [shuffledPlayers[j], shuffledPlayers[i]];
    }

    const newTeams: { [playerId: string]: 0 | 1 | null } = {};
    const bots = { ...lobbyData.bots };
    const teamSize = Math.ceil(shuffledPlayers.length / 2);

    shuffledPlayers.forEach((player, i) => {
      newTeams[player] = i < teamSize ? 0 : 1;
      if (bots[player]) bots[player] = { ...bots[player], slot: i % teamSize };
    });

    const lobbyLog = lobbyLogger(lobbyData);
    const actorRef = lobbyLog.ref(userId);
    lobbyLog.add('Z', actorRef + lobbyData.players.map(pid => `${lobbyLog.ref(pid)}${newTeams[pid]}`).join(''));
    transaction.update(lobbyRef, {
      teams: newTeams,
      ...(lobbyData.bots && { bots }),
      ...lobbyActivityFields('waiting'),
      ...lobbyLog.fields()
    });
  });

  return { success: true };
});

interface UpdateLobbySettingsData {
  lobbyId: string;
  name?: string;
  challengeMode?: boolean;
  bluffQuestions?: boolean;
  declarationMode?: 'own-turn' | 'team-turn' | 'anytime';
  harshDeclarations?: boolean;
  highSuitsDouble?: boolean;
}

export const updateLobbySettings = onCall(callableOptions, async (request) => {
  const userId = requireAuth(request);
  const { lobbyId, name, challengeMode, bluffQuestions, declarationMode, harshDeclarations, highSuitsDouble } =
    (request.data ?? {}) as UpdateLobbySettingsData;

  requireString(lobbyId, 'lobbyId');

  // Renaming: same rules as a name given at creation, except it can't be blank
  let newName: string | undefined;
  if (name !== undefined) {
    if (typeof name !== 'string') {
      throw new HttpsError('invalid-argument', 'name must be a string');
    }
    newName = name.trim().replace(/\s+/g, ' ');
    if (newName.length === 0) {
      throw new HttpsError('invalid-argument', 'Lobby name cannot be empty');
    }
    if (newName.length > MAX_LOBBY_NAME_LENGTH) {
      throw new HttpsError('invalid-argument', `Lobby name must be ${MAX_LOBBY_NAME_LENGTH} characters or less`);
    }
    if (containsProfanity(newName)) {
      throw new HttpsError('invalid-argument', 'Lobby name contains inappropriate language');
    }
  }

  // Check rate limit
  await checkRateLimit(userId, 'lobby:updateLobbySettings');

  const lobbyRef = db.collection('lobbies').doc(lobbyId);

  await db.runTransaction(async (transaction) => {
    const lobbySnap = await transaction.get(lobbyRef);

    if (!lobbySnap.exists) {
      throw new HttpsError('not-found', 'Lobby not found');
    }

    const lobbyData = lobbySnap.data() as Lobby;

    // Only host can update settings
    if (lobbyData.createdBy !== userId) {
      throw new HttpsError('permission-denied', 'Only the host can update lobby settings');
    }

    if (lobbyData.status !== 'waiting') {
      throw new HttpsError('failed-precondition', 'Cannot change settings while game is in progress');
    }

    const updateData: Record<string, unknown> = {
      ...lobbyActivityFields('waiting')
    };

    if (newName !== undefined) {
      updateData.name = newName;
    }
    if (typeof challengeMode === 'boolean') {
      updateData.challengeMode = challengeMode;
    }
    if (typeof bluffQuestions === 'boolean') {
      updateData.bluffQuestions = bluffQuestions;
    }
    if (declarationMode && DECLARATION_MODES.includes(declarationMode)) {
      updateData.declarationMode = declarationMode;
    }
    if (typeof harshDeclarations === 'boolean') {
      updateData.harshDeclarations = harshDeclarations;
    }
    if (typeof highSuitsDouble === 'boolean') {
      updateData.highSuitsDouble = highSuitsDouble;
    }

    // One event per setting that actually changed
    const settingCodes: { [field: string]: string } = {
      challengeMode: 'c', bluffQuestions: 'b', harshDeclarations: 'h', highSuitsDouble: 'x', declarationMode: 'd'
    };
    const modeCodes: { [mode: string]: string } = { 'own-turn': 'o', 'team-turn': 't', anytime: 'a' };
    const lobbyLog = lobbyLogger(lobbyData);
    const actorRef = lobbyLog.ref(userId);
    for (const [field, code] of Object.entries(settingCodes)) {
      const value = updateData[field];
      if (value === undefined || value === (lobbyData as unknown as Record<string, unknown>)[field]) continue;
      lobbyLog.add('O', `${actorRef}${code}${field === 'declarationMode' ? modeCodes[value as string] : value ? 1 : 0}`);
    }
    if (newName !== undefined && newName !== lobbyData.name) {
      lobbyLog.add('R', `${actorRef}${newName}`);
    }

    transaction.update(lobbyRef, { ...updateData, ...lobbyLog.fields() });
  });

  return { success: true };
});

// Starts a game from the lobby. While the lobby's previous game is over (on its game-over
// screen) the host can also use this to start a rematch straight away.
export const startLobby = onCall(callableOptions, async (request) => {
  const userId = requireAuth(request);
  const lobbyId = requireString(request.data?.lobbyId, 'lobbyId');
  // Rematch from a game-over screen: only if the lobby is still on that game (a delayed request
  // mustn't start a round after everyone went back to the lobby)
  const fromGameId: unknown = request.data?.fromGameId;

  // Check rate limit
  await checkRateLimit(userId, 'lobby:startLobby');

  const lobbyRef = db.collection('lobbies').doc(lobbyId);

  const { gameDocId, previousGameId, ignored } = await db.runTransaction(async (transaction) => {
    const lobbySnap = await transaction.get(lobbyRef);

    if (!lobbySnap.exists) {
      throw new HttpsError('not-found', 'Lobby not found');
    }

    const lobbyData = lobbySnap.data() as Lobby;

    // Only host can start
    if (lobbyData.createdBy !== userId) {
      throw new HttpsError('permission-denied', 'Only the host can start the game');
    }
    if (typeof fromGameId === 'string' && (lobbyData.status !== 'playing' || lobbyData.onGoingGame !== fromGameId)) {
      return { gameDocId: lobbyData.onGoingGame, previousGameId: null, ignored: true };
    }

    let previousGame: string | null = null;
    if (lobbyData.status === 'playing' && lobbyData.onGoingGame) {
      const gameSnap = await transaction.get(db.collection('games').doc(lobbyData.onGoingGame));
      if (gameSnap.exists && !gameSnap.data()?.gameOver) {
        throw new HttpsError('failed-precondition', 'A game is already in progress');
      }
      previousGame = lobbyData.onGoingGame;
    } else if (lobbyData.status !== 'waiting' && lobbyData.status !== 'playing') {
      throw new HttpsError('failed-precondition', 'Lobby is not ready to start');
    }

    if (lobbyData.players.length < MIN_PLAYERS) {
      throw new HttpsError('failed-precondition', `You need at least ${MIN_PLAYERS} players to start`);
    }
    if (!areTeamsEven(lobbyData)) {
      throw new HttpsError('failed-precondition', 'Teams must be even to start the game');
    }

    const teamAssignments: { [playerId: string]: 0 | 1 } = {};
    for (const playerId of lobbyData.players) {
      const team = lobbyData.teams[playerId];
      if (team !== 0 && team !== 1) {
        throw new HttpsError('failed-precondition', 'All players must be assigned to a team');
      }
      teamAssignments[playerId] = team;
    }

    const newGameDocId = createGameInTransaction(
      transaction, lobbyId, lobbyData.players, teamAssignments, lobbyData.uuid || lobbyId, getGameOptions(lobbyData)
    );

    const lobbyLog = lobbyLogger(lobbyData);
    lobbyLog.add('G', `${lobbyLog.ref(userId)}${newGameDocId}`);
    transaction.update(lobbyRef, {
      status: 'playing',
      onGoingGame: newGameDocId,
      historicalScores: lobbyData.historicalScores || { 0: 0, 1: 0 },
      ...lobbyActivityFields('playing'),
      ...lobbyLog.fields()
    });

    return { gameDocId: newGameDocId, previousGameId: previousGame, ignored: false };
  });

  if (previousGameId) {
    await archiveGameById(previousGameId);
  }

  return { success: true, gameDocId, ...(ignored && { ignored: true }) };
});

// Sends everyone back to the lobby. Anyone can do this once the game is over; only the host
// can end a game that is still being played.
export const returnToLobby = onCall(callableOptions, async (request) => {
  const userId = requireAuth(request);
  const lobbyId = requireString(request.data?.lobbyId, 'lobbyId');
  // Optional: the game the caller is looking at. If the lobby has moved on to a newer game, do nothing.
  const expectedGameId: unknown = request.data?.gameDocId;

  // Check rate limit
  await checkRateLimit(userId, 'lobby:returnToLobby');

  const lobbyRef = db.collection('lobbies').doc(lobbyId);

  const gameDocId = await db.runTransaction(async (transaction) => {
    const lobbySnap = await transaction.get(lobbyRef);
    if (!lobbySnap.exists) {
      throw new HttpsError('not-found', 'Lobby not found');
    }

    const lobbyData = lobbySnap.data() as Lobby;

    if (!lobbyData.players.includes(userId)) {
      throw new HttpsError('permission-denied', 'You are not in this lobby');
    }

    const onGoingGame = lobbyData.onGoingGame;
    if (typeof expectedGameId === 'string' && expectedGameId !== onGoingGame) {
      return null;
    }
    if (onGoingGame) {
      const gameSnap = await transaction.get(db.collection('games').doc(onGoingGame));
      if (gameSnap.exists && !gameSnap.data()?.gameOver && lobbyData.createdBy !== userId) {
        throw new HttpsError('permission-denied', 'Only the host can end a game in progress');
      }
    } else if (lobbyData.status === 'waiting') {
      return null; // Already back in the lobby
    }

    const lobbyLog = lobbyLogger(lobbyData);
    lobbyLog.add('K', lobbyLog.ref(userId));
    transaction.update(lobbyRef, {
      status: 'waiting',
      onGoingGame: null,
      ...lobbyActivityFields('waiting'),
      ...lobbyLog.fields()
    });

    return onGoingGame;
  });

  // Archive the game (as completed, or unfinished if it was cut short)
  if (gameDocId) {
    await archiveGameById(gameDocId);
  }

  return { success: true };
});

// Scheduled lobby cleanup, every 15 minutes. Every lobby write sets `nextCheckAt`
// (lobbyActivityFields): 30 minutes after the last activity while waiting, 24 hours otherwise. So
// this reads only lobbies that are due (a single-field range query, no composite index) and:
// - marks waiting lobbies idle for 30+ minutes stale, to be looked at again when they'd expire
// - archives lobbies idle for 24+ hours with no game in progress to deletedLobbies
// - looks again later at lobbies whose game is still running or only just finished
// Lobbies written before nextCheckAt existed are picked up by an hourly pass (lastActivityAt, or
// createdAt for the oldest ones); any the hourly pass can't get to are made due right away, so the
// 15-minute runs keep working through them. Runs stay within the Cloudflare Workers free plan's 50
// requests: idle lobbies without a game are archived together in one transaction (2 requests for
// up to 40 of them), and lobbies with a game, which take ~9 requests each, share a fixed budget.
// Whatever doesn't fit stays due for the next run.
const GAME_LOBBY_BUDGET_PER_RUN = 36;
// Archiving a lobby with a game: read the game, archive the lobby (read + commit), clear players'
// pointers (read + commit), archive the game (3 reads + 1 commit)
const GAME_LOBBY_EXPIRY_COST = 9;
const BULK_EXPIRY_MAX_LOBBIES = 40;
const BULK_EXPIRY_MAX_WRITES = 450; // a commit allows 500
const LIVE_GAME_RECHECK_MS = 60 * 60 * 1000;

const toMillis = (value: unknown): number => {
  if (typeof value === 'number') return value;
  if (value && typeof (value as { toMillis?: unknown }).toMillis === 'function') {
    return (value as { toMillis: () => number }).toMillis();
  }
  return 0;
};

// Clears currentLobbyId for the players still pointing at the lobby (not ones who moved on),
// all in one transaction
const clearCurrentLobbyPointers = async (uids: string[], lobbyId: string): Promise<void> => {
  if (uids.length === 0) return;
  const userRefs = uids.map(uid => db.collection('users').doc(uid));
  await db.runTransaction(async (transaction) => {
    const snaps = await transaction.getAll(...userRefs);
    snaps.forEach((snap, i) => {
      if (snap.exists && snap.data()?.currentLobbyId === lobbyId) {
        transaction.update(userRefs[i], { currentLobbyId: null, updatedAt: FieldValue.serverTimestamp() });
      }
    });
  });
};

// Archives idle lobbies that have no game in one transaction (2 requests in all). Each lobby is
// re-read and left alone if anything happened since `seen` was read (the same test as
// moveLobbyToDeleted), and players still pointing at an archived lobby have the pointer cleared.
// Returns the ids archived.
const expireIdleLobbies = async (seen: Array<{ id: string; data: Lobby }>): Promise<string[]> => {
  if (seen.length === 0) return [];
  const lobbyRefs = seen.map(({ id }) => db.collection('lobbies').doc(id));
  const uids = [...new Set(seen.flatMap(({ data }) => humans(data)))];
  const userRefs = uids.map(uid => db.collection('users').doc(uid));
  return db.runTransaction(async (transaction) => {
    const snaps = await transaction.getAll(...lobbyRefs, ...userRefs);
    const archived = new Set<string>();
    snaps.slice(0, seen.length).forEach((snap, i) => {
      if (!snap.exists) return;
      const current = snap.data() as Lobby;
      const before = seen[i].data;
      const unchanged = current.lastActivityAt === before.lastActivityAt &&
        current.status === before.status &&
        current.onGoingGame === before.onGoingGame &&
        (current.players || []).length === (before.players || []).length;
      if (!unchanged || current.onGoingGame) return;
      archiveLobbyInTransaction(transaction, seen[i].id, current);
      archived.add(seen[i].id);
    });
    snaps.slice(seen.length).forEach((snap, i) => {
      const pointer = snap.data()?.currentLobbyId;
      if (snap.exists && typeof pointer === 'string' && archived.has(pointer)) {
        transaction.update(userRefs[i], { currentLobbyId: null, updatedAt: FieldValue.serverTimestamp() });
      }
    });
    return [...archived];
  });
};

export const checkInactiveLobbies = onSchedule('every 15 minutes', async () => {
  const now = Date.now();
  const staleCutoff = now - LOBBY_STALE_AFTER_MS;
  const expiryCutoff = now - LOBBY_EXPIRE_AFTER_MS;

  const due = await db.collection('lobbies').where('nextCheckAt', '<=', now).get();
  let candidates: DocumentSnapshot[] = due.docs;
  if (new Date(now).getUTCMinutes() < 15) {
    const active = await db.collection('lobbies').where('status', 'in', ['waiting', 'playing']).get();
    candidates = candidates.concat(active.docs.filter(doc => doc.data().nextCheckAt === undefined));
  }

  // Stale marks and rescheduling go out together in one batched write at the end
  const batch = db.batch();
  let batched = 0;
  let staleCount = 0;
  const reschedule = (lobbyDoc: DocumentSnapshot, fields: Record<string, unknown>): void => {
    if (batched >= 500) return; // still due; next run
    batch.update(lobbyDoc.ref, fields);
    batched++;
  };
  let budget = GAME_LOBBY_BUDGET_PER_RUN;
  const idle: Array<{ id: string; data: Lobby }> = [];
  let idleWrites = 0;
  const keepDue = (lobbyDoc: DocumentSnapshot, lobbyData: Lobby): void => {
    // Not handled this run; a lobby without nextCheckAt becomes due for the next one
    if ((lobbyData as { nextCheckAt?: number }).nextCheckAt === undefined) {
      reschedule(lobbyDoc, { nextCheckAt: now });
    }
  };

  for (const lobbyDoc of candidates) {
    try {
      const lobbyData = lobbyDoc.data() as Lobby;
      if (lobbyData.status !== 'waiting' && lobbyData.status !== 'playing') continue;
      let lastActivity = toMillis(lobbyData.lastActivityAt) || toMillis(lobbyData.createdAt);

      // Active since nextCheckAt was set (or never had one): look again when it's due
      if (lastActivity >= staleCutoff) {
        const wait = lobbyData.status === 'waiting' ? LOBBY_STALE_AFTER_MS : LOBBY_EXPIRE_AFTER_MS;
        reschedule(lobbyDoc, { nextCheckAt: lastActivity + wait });
        continue;
      }

      if (lastActivity < expiryCutoff) {
        // No game: archived with the others in one transaction after the loop
        if (!lobbyData.onGoingGame) {
          const writes = 2 + (lobbyData.players || []).length;
          if (idle.length >= BULK_EXPIRY_MAX_LOBBIES || idleWrites + writes > BULK_EXPIRY_MAX_WRITES) {
            keepDue(lobbyDoc, lobbyData);
            continue;
          }
          idle.push({ id: lobbyDoc.id, data: lobbyData });
          idleWrites += writes;
          continue;
        }

        if (budget < GAME_LOBBY_EXPIRY_COST) {
          keepDue(lobbyDoc, lobbyData);
          continue;
        }
        budget -= GAME_LOBBY_EXPIRY_COST;

        if (lobbyData.status === 'playing' && lobbyData.onGoingGame) {
          const gameSnap = await db.collection('games').doc(lobbyData.onGoingGame).get();
          if (gameSnap.exists) {
            const game = gameSnap.data();
            // Games still in progress are handled by checkInactiveGames
            if (game?.gameOver == null) {
              reschedule(lobbyDoc, { nextCheckAt: now + LIVE_GAME_RECHECK_MS });
              continue;
            }
            // A game that ended because everyone left (abandoned) isn't player activity: its
            // lastActivityAt is when the cleanup forfeited it
            if (game.endReason !== 'abandoned') {
              lastActivity = Math.max(lastActivity, toMillis(game.lastActivityAt));
            }
            if (lastActivity >= expiryCutoff) {
              reschedule(lobbyDoc, { nextCheckAt: lastActivity + LOBBY_EXPIRE_AFTER_MS });
              continue;
            }
          }
        }

        // Skipped if the lobby saw activity since it was read above
        if (!(await moveLobbyToDeleted(lobbyDoc.id, lobbyData))) continue;
        await clearCurrentLobbyPointers(humans(lobbyData), lobbyDoc.id);
        console.log(`Lobby ${lobbyDoc.id} expired after 24h of inactivity`);
        continue;
      }

      // Idle between 30 minutes and 24 hours: waiting lobbies go stale; check again at expiry time
      const fields: Record<string, unknown> = { nextCheckAt: lastActivity + LOBBY_EXPIRE_AFTER_MS };
      if (lobbyData.status === 'waiting' && lobbyData.stale !== true) {
        fields.stale = true;
        staleCount++;
      }
      reschedule(lobbyDoc, fields);
    } catch (error) {
      console.error(`Failed to clean up lobby ${lobbyDoc.id}:`, error);
    }
  }

  if (idle.length > 0) {
    try {
      const archived = await expireIdleLobbies(idle);
      if (archived.length > 0) console.log(`Expired ${archived.length} idle lobbies after 24h of inactivity: ${archived.join(', ')}`);
    } catch (error) {
      console.error('Failed to expire idle lobbies:', error);
      for (const { id, data } of idle) {
        const lobbyDoc = candidates.find(doc => doc.id === id);
        if (lobbyDoc) keepDue(lobbyDoc, data);
      }
    }
  }

  if (batched > 0) {
    try {
      await batch.commit();
      if (staleCount > 0) console.log(`Marked ${staleCount} lobbies as stale`);
    } catch (error) {
      // e.g. one of them was deleted meanwhile; they all stay due and are retried next run
      console.error('Failed to update lobby check times:', error);
    }
  }
});
