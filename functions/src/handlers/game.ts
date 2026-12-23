import { onCall, HttpsError, type CallableRequest } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import * as admin from 'firebase-admin';
import { FieldValue, type DocumentReference, type Transaction } from 'firebase-admin/firestore';
import { randomUUID } from 'crypto';
import { decide, knownDeclaration, type BotView } from '../bots';
import { arrangeSeats, type BotRoster } from '../shared/seats';
import { checkRateLimit } from '../rateLimiter';
import {
  LOG_VERSION, encodeCard, encodeDeal, encodeHalfSuit, logEntry, lobbyLogger, type GameEventType
} from '../utils/gameLog';
import { lobbyActivityFields } from '../utils/lobbyActivity';

const db = admin.firestore();

const corsOrigins = ['https://playfish.io', 'http://localhost:5173', 'http://localhost:3000'];
const callableOptions = { cors: corsOrigins, invoker: 'public' as const };

// Types
type Suit = 'spades' | 'hearts' | 'diamonds' | 'clubs';
type Rank = 'A' | '2' | '3' | '4' | '5' | '6' | '7' | '9' | '10' | 'J' | 'Q' | 'K';
type Team = 0 | 1;

interface Card {
  suit: Suit;
  rank: Rank;
  halfSuit: string;
}

interface Turn {
  askerId: string;
  targetId: string;
  card: Card;
  success: boolean;
  timestamp: Date;
}

interface Declaration {
  declareeId: string;
  halfSuit: string;
  team: Team;
  assignments: { [cardKey: string]: string };
  correct: boolean;
  forfeit: boolean; // true if team had all cards but wrong distribution (neither team scores)
  timestamp: Date;
}

interface LeftPlayer {
  odId: string;
  odAt: number;
  reason?: 'left' | 'inactive';
}

interface ChallengePhase {
  active: boolean;
  challengerId: string;
  challengedTeam: Team;
  selectedHalfSuit: string;
  responses: { [playerId: string]: 'pass' | 'declare' | null };
  declareRaceWinner?: string;
  startedAt: number;
  challengerMustDeclare?: boolean;
}

interface Game {
  bots?: BotRoster;
  id: string;
  uuid: string;
  lobbyUuid: string;
  gameId: string;
  players: string[];
  teams: { [playerId: string]: Team };
  // Legacy games stored every hand on the game doc, which any signed-in user can read.
  // New games keep each hand in games/{id}/hands/{uid} (readable only by its owner)
  // and publish just the counts here.
  playerHands?: { [playerId: string]: Card[] };
  handCounts?: { [playerId: string]: number };
  currentTurn: string;
  turnOrder: string[];
  turns: Turn[];
  scores: { 0: number; 1: number };
  completedHalfsuits: string[];
  declarations: Declaration[];
  declarePhase: {
    active: boolean;
    declareeId: string | null;
    selectedHalfSuit?: string;
    selectedTeam?: Team;
  } | null;
  gameOver: { winner: Team | null } | null;
  endReason?: 'forfeit' | 'abandoned';
  replayVotes: string[];
  leftPlayer: LeftPlayer | null;
  createdAt: Date;
  lastActivityAt: number; // timestamp of last action
  challengeMode: boolean;
  turnActed: boolean; // true after askForCard or startDeclaration
  challengePhase: ChallengePhase | null;
  bluffQuestions?: boolean; // allow asking for cards you already hold
  declarationMode?: 'own-turn' | 'team-turn' | 'anytime'; // who can declare when
  harshDeclarations?: boolean; // wrong distribution = opponent scores (default true)
  highSuitsDouble?: boolean; // high half-suits worth 2 points
  log?: string[]; // compact event log (see utils/gameLog.ts)
  logT0?: number; // log times are ms after this
}

const LEAVE_TIMEOUT_SECONDS = 60;
// Fish is played 2v2, 3v3 or 4v4
export const MIN_PLAYERS = 4;
const INACTIVITY_TIMEOUT_MS = 60 * 60 * 1000; // 1 hour
const CHALLENGE_TIMEOUT_MS = 30 * 1000; // 30 seconds

// Card helpers
const suits: Suit[] = ['spades', 'hearts', 'diamonds', 'clubs'];
const ranks: Rank[] = ['A', '2', '3', '4', '5', '6', '7', '9', '10', 'J', 'Q', 'K'];
const lowRanks: Rank[] = ['2', '3', '4', '5', '6', '7'];
const highRanks: Rank[] = ['9', '10', 'J', 'Q', 'K', 'A'];

const ALL_HALF_SUITS: string[] = suits.flatMap(suit => [`low-${suit}`, `high-${suit}`]);
const TOTAL_HALF_SUITS = ALL_HALF_SUITS.length;

const getHalfSuitFromCard = (suit: Suit, rank: Rank): string =>
  `${lowRanks.includes(rank) ? 'low' : 'high'}-${suit}`;

const isValidHalfSuit = (value: unknown): value is string =>
  typeof value === 'string' && ALL_HALF_SUITS.includes(value);

// Never trust a client-supplied halfSuit: derive it from the suit and rank.
const parseCard = (value: unknown): Card | null => {
  if (!value || typeof value !== 'object') return null;
  const { suit, rank } = value as { suit?: unknown; rank?: unknown };
  if (!suits.includes(suit as Suit) || !ranks.includes(rank as Rank)) return null;
  return { suit: suit as Suit, rank: rank as Rank, halfSuit: getHalfSuitFromCard(suit as Suit, rank as Rank) };
};

const getAllCardsInHalfSuit = (halfSuit: string): Card[] => {
  const [lowOrHigh, suit] = halfSuit.split('-') as [string, Suit];
  return (lowOrHigh === 'low' ? lowRanks : highRanks).map(rank => ({ suit, rank, halfSuit }));
};

const getCardKey = (card: Card): string => `${card.suit}-${card.rank}`;

const hasCard = (hand: Card[], targetCard: Card): boolean =>
  hand.some(card => card.suit === targetCard.suit && card.rank === targetCard.rank);

const otherTeam = (team: Team): Team => (team === 0 ? 1 : 0);

const createDeck = (): Card[] =>
  suits.flatMap(suit => ranks.map(rank => ({ suit, rank, halfSuit: getHalfSuitFromCard(suit, rank) })));

const shuffle = <T>(items: T[]): T[] => {
  const shuffled = [...items];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
};

const dealHands = (players: string[]): { [playerId: string]: Card[] } => {
  const deck = shuffle(createDeck());
  const hands: { [playerId: string]: Card[] } = {};
  players.forEach(playerId => { hands[playerId] = []; });
  deck.forEach((card, i) => { hands[players[i % players.length]].push(card); });
  return hands;
};

// Teams sit alternately around the table (A B A B ...), in lobby row order.
const seatAlternately = (players: string[], teams: Record<string, Team>, bots?: BotRoster): string[] => {
  const order = (team: Team) => arrangeSeats(players.filter(p => teams[p] === team), bots)
    .filter((id): id is string => id !== null);
  const team0 = order(0);
  const team1 = order(1);
  const seated: string[] = [];
  for (let i = 0; i < Math.max(team0.length, team1.length); i++) {
    if (team0[i]) seated.push(team0[i]);
    if (team1[i]) seated.push(team1[i]);
  }
  return seated;
};

// Game state helpers
const getTeamPlayers = (game: Game, team: Team): string[] =>
  game.players.filter(playerId => game.teams[playerId] === team);

const getOpponents = (game: Game, playerId: string): string[] => {
  const playerTeam = game.teams[playerId];
  if (playerTeam === undefined) return [];
  return game.players.filter(id => id !== playerId && game.teams[id] !== playerTeam);
};

const getHandCount = (game: Game, playerId: string): number =>
  game.handCounts?.[playerId] ?? game.playerHands?.[playerId]?.length ?? 0;

const isPlayerAlive = (game: Game, playerId: string): boolean => getHandCount(game, playerId) > 0;

const teamHasCards = (game: Game, team: Team): boolean =>
  getTeamPlayers(game, team).some(playerId => isPlayerAlive(game, playerId));

const handRef = (gameRef: DocumentReference, playerId: string) => gameRef.collection('hands').doc(playerId);

// Reads hands inside a transaction; call it before any transaction writes.
const readHands = async (
  transaction: Transaction,
  gameRef: DocumentReference,
  game: Game,
  playerIds: string[]
): Promise<{ [playerId: string]: Card[] }> => {
  if (game.playerHands) {
    return Object.fromEntries(playerIds.map(playerId => [playerId, game.playerHands?.[playerId] ?? []]));
  }
  if (playerIds.length === 0) return {};
  const snaps = await transaction.getAll(...playerIds.map(playerId => handRef(gameRef, playerId)));
  return Object.fromEntries(snaps.map((snap, i) => [playerIds[i], (snap.data()?.cards as Card[] | undefined) ?? []]));
};

// Writes changed hands and returns the game-doc fields that keep handCounts in sync.
// Legacy games move every hand off the public game doc on their first write.
const writeHands = (
  transaction: Transaction,
  gameRef: DocumentReference,
  game: Game,
  changed: { [playerId: string]: Card[] }
): Record<string, unknown> => {
  const hands = game.playerHands ? { ...game.playerHands, ...changed } : changed;
  const handCounts = { ...(game.handCounts ?? {}) };
  for (const [playerId, cards] of Object.entries(hands)) {
    transaction.set(handRef(gameRef, playerId), { cards });
    handCounts[playerId] = cards.length;
  }
  return game.playerHands ? { handCounts, playerHands: FieldValue.delete() } : { handCounts };
};

const getWinThreshold = (game: Game): number => {
  const maxPoints = game.highSuitsDouble ? 12 : 8; // 4×2+4×1 or 8×1
  return Math.floor(maxPoints / 2) + 1; // 7 or 5
};

// A team wins as soon as it has clinched a majority of the points. Otherwise the game ends
// once every half-suit is claimed (or cancelled): higher score wins, equal scores tie.
const computeGameOver = (game: Game, scores: { 0: number; 1: number }, completedCount: number): Game['gameOver'] => {
  const threshold = getWinThreshold(game);
  if (scores[0] >= threshold) return { winner: 0 };
  if (scores[1] >= threshold) return { winner: 1 };
  if (completedCount >= TOTAL_HALF_SUITS) {
    if (scores[0] === scores[1]) return { winner: null };
    return { winner: scores[0] > scores[1] ? 0 : 1 };
  }
  return null;
};

// Event log: every action appends one compact entry to game.log in the write it already makes
const gameT0 = (game: Game): number =>
  game.logT0 ?? (game.createdAt as unknown as { toMillis?: () => number })?.toMillis?.() ?? Date.now();

export const seatOf = (game: Game, playerId: string): string => {
  const seat = game.players.indexOf(playerId);
  return seat === -1 ? '?' : seat.toString(36);
};

export const gameLogEntry = (game: Game, type: GameEventType, payload = ''): string =>
  logEntry(gameT0(game), type, payload);

// Fields to merge into a game write to append events (explicit append: identical entries are kept)
export const appendGameLog = (game: Game, ...entries: string[]): { log: string[]; logT0: number } => ({
  log: [...(game.log ?? []), ...entries],
  logT0: gameT0(game)
});

// Request helpers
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

const loadGame = async (transaction: Transaction, gameRef: DocumentReference): Promise<Game> => {
  const gameSnap = await transaction.get(gameRef);
  if (!gameSnap.exists) {
    throw new HttpsError('not-found', 'Game not found');
  }
  return { id: gameSnap.id, ...gameSnap.data() } as Game;
};

// While a player has left the game is paused; only an inactive player making a move (within their
// 60 seconds) may resume it.
const assertNotPaused = (game: Game, playerId: string): void => {
  if (!game.leftPlayer) return;
  if (game.leftPlayer.reason !== 'inactive' || game.leftPlayer.odId !== playerId) {
    throw new HttpsError('failed-precondition', 'Game is paused - a player has left');
  }
  if (Date.now() - game.leftPlayer.odAt >= LEAVE_TIMEOUT_SECONDS * 1000) {
    throw new HttpsError('failed-precondition', 'Your time to return has run out');
  }
};

const resumesInactivePlayer = (game: Game, playerId: string): boolean =>
  game.leftPlayer?.reason === 'inactive' && game.leftPlayer.odId === playerId;

// Archival
// When the scheduler next has to look at a game: the leave/inactivity countdown, an open
// challenge's response window, or an hour without activity. Finished games have none.
export const gameDeadlineAt = (
  state: Pick<Game, 'gameOver' | 'leftPlayer' | 'challengePhase' | 'declarePhase' | 'lastActivityAt'>
): number | null => {
  if (state.gameOver) return null;
  if (state.leftPlayer) return state.leftPlayer.odAt + LEAVE_TIMEOUT_SECONDS * 1000;
  if (state.challengePhase?.active && !state.declarePhase?.active) return state.challengePhase.startedAt + CHALLENGE_TIMEOUT_MS;
  return (state.lastActivityAt || Date.now()) + INACTIVITY_TIMEOUT_MS;
};

// Adds `deadlineAt` to a game update, computed from the game as it will be after the update, so
// the cleanup job can query `deadlineAt <= now` instead of scanning every game.
export const withDeadline = (game: Game, update: Record<string, unknown>): Record<string, unknown> => {
  const next: Record<string, unknown> = { ...game };
  for (const [key, value] of Object.entries(update)) {
    if (!key.includes('.')) next[key] = value; // dotted fields don't affect the deadline
  }
  const deadlineAt = gameDeadlineAt(next as unknown as Game);
  return { ...update, deadlineAt: deadlineAt ?? FieldValue.delete() };
};

// Reads the game's lobby (call before any transaction writes) and returns a function that credits
// a win to it in the same transaction. The win only counts if the lobby is still the one this game
// was played in (matching uuid, since room codes get reused; older lobbies used their id instead)
// and this is still its current game (a detached old game can't score for a later round).
const prepareLobbyWin = async (transaction: Transaction, game: Game): Promise<(winner: Team | null) => void> => {
  const lobbyRef = db.collection('lobbies').doc(game.gameId);
  const lobbySnap = await transaction.get(lobbyRef);
  return (winner) => {
    if (winner === null || !lobbySnap.exists) return; // tie, or the lobby is gone
    const currentUuid = lobbySnap.data()?.uuid || game.gameId;
    if (game.lobbyUuid && currentUuid !== game.lobbyUuid) return;
    if (lobbySnap.data()?.onGoingGame !== game.id) return;
    transaction.update(lobbyRef, { [`historicalScores.${winner}`]: FieldValue.increment(1) });
  };
};

// Moves a game (and its private hands) out of the live `games` collection.
// Finished games go to completedGames; forfeited or abandoned ones to unfinishedGames.
// Fields an archive doesn't need when the game has an event log: they're all derivable from the
// initial deal plus the log (or are live-play bookkeeping).
const ARCHIVE_DROPPED_FIELDS = new Set([
  'turns', 'declarations', 'playerHands', 'handCounts', 'turnOrder', 'replayVotes', 'declarePhase',
  'challengePhase', 'leftPlayer', 'turnActed', 'deadlineAt', 'currentTurn'
]);

export const archiveGameById = async (gameDocId: string): Promise<void> => {
  const gameRef = db.collection('games').doc(gameDocId);
  const dealRef = db.collection('gameDeals').doc(gameDocId);
  const [gameSnap, handsSnap, dealSnap] = await Promise.all([gameRef.get(), gameRef.collection('hands').get(), dealRef.get()]);
  const batch = db.batch();
  handsSnap.docs.forEach(doc => batch.delete(doc.ref));
  if (dealSnap.exists) batch.delete(dealRef);

  if (gameSnap.exists) {
    const game = gameSnap.data() as Omit<Game, 'id'>;
    const completed = !!game.gameOver && !game.endReason;
    // Games with the full record (initial deal + event log) are stored compactly. Older games that
    // only picked up a log late (no deal) keep everything, so their earlier moves aren't lost.
    const compact = Array.isArray(game.log) && dealSnap.exists;
    const archived = compact
      ? {
          ...Object.fromEntries(Object.entries(game).filter(([key]) => !ARCHIVE_DROPPED_FIELDS.has(key))),
          deal: dealSnap.data()?.deal ?? null,
          logVersion: LOG_VERSION
        }
      : {
          ...game,
          playerHands: game.playerHands ?? Object.fromEntries(handsSnap.docs.map(doc => [doc.id, doc.data().cards ?? []]))
        };
    batch.set(db.collection(completed ? 'completedGames' : 'unfinishedGames').doc(gameDocId), {
      ...archived,
      archivedAt: FieldValue.serverTimestamp(),
      ...(!completed && { endReason: game.endReason ?? 'abandoned' })
    });
    batch.delete(gameRef);
  }

  await batch.commit();
};

export type ForfeitResult = 'ended' | 'not-found' | 'not-a-player' | 'already-over' | 'no-left-player' | 'too-early';

// Ends a paused game in favour of the team opposite the player who left. The game doc stays
// in place (with gameOver set) so everyone sees the result; returnToLobby/replay archive it.
export const endGameByForfeit = async (
  gameDocId: string,
  reason: 'forfeit' | 'abandoned',
  options: { minElapsedMs?: number; requesterId?: string } = {}
): Promise<ForfeitResult> => {
  const gameRef = db.collection('games').doc(gameDocId);

  const outcome = await db.runTransaction(async (transaction) => {
    const gameSnap = await transaction.get(gameRef);
    if (!gameSnap.exists) return { status: 'not-found' as const };

    const game = { id: gameSnap.id, ...gameSnap.data() } as Game;
    if (options.requesterId && !game.players.includes(options.requesterId)) return { status: 'not-a-player' as const };
    if (game.gameOver) return { status: 'already-over' as const };
    if (!game.leftPlayer) return { status: 'no-left-player' as const };
    if (Date.now() - game.leftPlayer.odAt < (options.minElapsedMs ?? 0)) return { status: 'too-early' as const };

    const creditLobbyWin = await prepareLobbyWin(transaction, game);
    const winner = otherTeam(game.teams[game.leftPlayer.odId]);
    creditLobbyWin(winner);
    transaction.update(gameRef, withDeadline(game, {
      ...appendGameLog(game, gameLogEntry(game, 'F', `${winner}${reason === 'abandoned' ? 'a' : 'f'}`)),
      gameOver: { winner },
      endReason: reason,
      leftPlayer: null,
      declarePhase: null,
      challengePhase: null,
      // A player-triggered forfeit is activity; an automatic abandonment isn't (nobody was there),
      // so it doesn't restart the lobby's 24h expiry clock
      ...(reason === 'forfeit' && { lastActivityAt: Date.now() })
    }));
    return { status: 'ended' as const };
  });

  return outcome.status;
};

// Game creation
export interface GameOptions {
  bots?: BotRoster;
  challengeMode?: boolean;
  bluffQuestions?: boolean;
  declarationMode?: 'own-turn' | 'team-turn' | 'anytime';
  harshDeclarations?: boolean;
  highSuitsDouble?: boolean;
}

// Creates a game (and each player's private hand) as part of the caller's transaction.
export const createGameInTransaction = (
  transaction: Transaction,
  lobbyId: string,
  players: string[],
  teamAssignments: { [playerId: string]: Team },
  lobbyUuid: string,
  options: GameOptions = {}
): string => {
  const seated = seatAlternately(players, teamAssignments, options.bots);
  const hands = dealHands(seated);
  const gameRef = db.collection('games').doc();
  const startedAt = Date.now();

  // The initial deal is secret during play, so it's kept out of the game doc; it's joined to the
  // game's archive when it ends (no security rule matches gameDeals, so clients can't read it)
  transaction.set(db.collection('gameDeals').doc(gameRef.id), {
    deal: encodeDeal(seated, hands),
    players: seated,
    logVersion: LOG_VERSION,
    createdAt: startedAt
  });

  const teams: { [playerId: string]: Team } = {};
  const handCounts: { [playerId: string]: number } = {};
  for (const playerId of seated) {
    teams[playerId] = teamAssignments[playerId];
    handCounts[playerId] = hands[playerId].length;
    transaction.set(handRef(gameRef, playerId), { cards: hands[playerId] });
  }

  transaction.set(gameRef, {
    uuid: randomUUID(),
    lobbyUuid,
    gameId: lobbyId,
    players: seated,
    ...(options.bots && Object.keys(options.bots).length && { bots: options.bots }),
    teams,
    handCounts,
    currentTurn: seated[Math.floor(Math.random() * seated.length)],
    turnOrder: seated,
    turns: [],
    scores: { 0: 0, 1: 0 },
    completedHalfsuits: [],
    declarations: [],
    declarePhase: null,
    gameOver: null,
    replayVotes: [],
    leftPlayer: null,
    createdAt: FieldValue.serverTimestamp(),
    lastActivityAt: startedAt,
    deadlineAt: startedAt + INACTIVITY_TIMEOUT_MS,
    logT0: startedAt,
    log: [],
    challengeMode: options.challengeMode || false,
    turnActed: false,
    challengePhase: null,
    bluffQuestions: options.bluffQuestions || false,
    declarationMode: options.declarationMode || 'own-turn',
    harshDeclarations: options.harshDeclarations !== false, // default true
    highSuitsDouble: options.highSuitsDouble || false
  });

  return gameRef.id;
};

export const getGameOptions = (source: GameOptions): GameOptions => ({
  ...(source.bots && { bots: source.bots }),
  challengeMode: source.challengeMode || false,
  bluffQuestions: source.bluffQuestions || false,
  declarationMode: source.declarationMode || 'own-turn',
  harshDeclarations: source.harshDeclarations !== false,
  highSuitsDouble: source.highSuitsDouble || false
});

// Callable functions
export const askForCard = onCall(callableOptions, async (request) => {
  const askerId = requireAuth(request);
  const gameDocId = requireString(request.data?.gameDocId, 'gameDocId');
  const targetId = requireString(request.data?.targetId, 'targetId');
  const card = parseCard(request.data?.card);
  if (!card) {
    throw new HttpsError('invalid-argument', 'A valid card is required');
  }

  await checkRateLimit(askerId, 'game:askForCard');

  const gameRef = db.collection('games').doc(gameDocId);

  return await db.runTransaction(async (transaction) => {
    const game = await loadGame(transaction, gameRef);
    return applyAsk(transaction, gameRef, game, askerId, targetId, card);
  });
});

const applyAsk = async (
  transaction: Transaction, gameRef: DocumentReference, game: Game,
  askerId: string, targetId: string, card: Card, knownHand?: Card[]
) => {
  if (game.gameOver) {
    throw new HttpsError('failed-precondition', 'Game is already over');
  }
  if (game.declarePhase?.active) {
    throw new HttpsError('failed-precondition', 'Game is paused during declaration phase');
  }
  if (game.challengePhase?.active) {
    throw new HttpsError('failed-precondition', 'Game is paused during challenge phase');
  }
  assertNotPaused(game, askerId);
  if (game.currentTurn !== askerId) {
    throw new HttpsError('failed-precondition', 'It is not your turn');
  }
  if (!getOpponents(game, askerId).includes(targetId)) {
    throw new HttpsError('failed-precondition', 'You must ask a player on the opposing team');
  }
  if (!isPlayerAlive(game, targetId)) {
    throw new HttpsError('failed-precondition', 'You cannot ask a player who has no cards');
  }

  const hands = await readHands(transaction, gameRef, game, knownHand ? [targetId] : [askerId, targetId]);
  const askerHand = knownHand ?? hands[askerId];
  const targetHand = hands[targetId];

  // Only check "already have card" if bluff mode is disabled
  if (!game.bluffQuestions && hasCard(askerHand, card)) {
    throw new HttpsError('failed-precondition', 'You already have this card');
  }
  if (!askerHand.some(c => c.halfSuit === card.halfSuit)) {
    throw new HttpsError('failed-precondition', 'You must hold a card in that half-suit');
  }

  const targetHasCard = hasCard(targetHand, card);
  const changedHands = targetHasCard
    ? {
        [targetId]: targetHand.filter(c => !(c.suit === card.suit && c.rank === card.rank)),
        [askerId]: [...askerHand, card]
      }
    : {};

  const newTurn: Turn = { askerId, targetId, card, success: targetHasCard, timestamp: new Date() };

  transaction.update(gameRef, withDeadline(game, {
    ...writeHands(transaction, gameRef, game, changedHands),
    ...appendGameLog(game, gameLogEntry(game, 'A', `${seatOf(game, askerId)}${seatOf(game, targetId)}${encodeCard(card)}${targetHasCard ? 1 : 0}`)),
    currentTurn: targetHasCard ? askerId : targetId,
    turns: [...game.turns, newTurn],
    lastActivityAt: Date.now(),
    // A miss hands a fresh, not-yet-acted turn to the target
    turnActed: targetHasCard,
    ...(resumesInactivePlayer(game, askerId) && { leftPlayer: null })
  }));

  return { success: true, gotCard: targetHasCard };
};

// A player with no cards hands the turn to a teammate who has cards. Once the whole team is
// out of cards, they instead choose an opponent to take over (who must claim the rest).
export const passTurnToTeammate = onCall(callableOptions, async (request) => {
  const playerId = requireAuth(request);
  const gameDocId = requireString(request.data?.gameDocId, 'gameDocId');
  const recipientId = requireString(request.data?.teammateId, 'teammateId');

  await checkRateLimit(playerId, 'game:passTurnToTeammate');

  const gameRef = db.collection('games').doc(gameDocId);

  return await db.runTransaction(async (transaction) => {
    const game = await loadGame(transaction, gameRef);
    return applyPass(transaction, gameRef, game, playerId, recipientId);
  });
});

const applyPass = (
  transaction: Transaction, gameRef: DocumentReference, game: Game,
  playerId: string, recipientId: string
) => {
  if (game.gameOver) {
    throw new HttpsError('failed-precondition', 'Game is already over');
  }
  if (game.declarePhase?.active) {
    throw new HttpsError('failed-precondition', 'Cannot pass turn during a declaration');
  }
  if (game.challengePhase?.active) {
    throw new HttpsError('failed-precondition', 'Cannot pass turn during a challenge');
  }
  assertNotPaused(game, playerId);
  if (game.currentTurn !== playerId) {
    throw new HttpsError('failed-precondition', 'It is not your turn');
  }
  if (isPlayerAlive(game, playerId)) {
    throw new HttpsError('failed-precondition', 'You can only pass the turn if you have no cards');
  }
  if (!teamHasCards(game, otherTeam(game.teams[playerId]))) {
    // Endgame: with the opponents out of cards, whoever has the turn claims everything left
    throw new HttpsError('failed-precondition', 'Declare the remaining half-suits instead');
  }
  if (recipientId === playerId || !game.players.includes(recipientId)) {
    throw new HttpsError('invalid-argument', 'Invalid player');
  }
  if (!isPlayerAlive(game, recipientId)) {
    throw new HttpsError('failed-precondition', 'That player must have cards to receive the turn');
  }

  const myTeam = game.teams[playerId];
  if (game.teams[recipientId] !== myTeam && teamHasCards(game, myTeam)) {
    throw new HttpsError('failed-precondition', 'You can only pass to a teammate');
  }

  transaction.update(gameRef, withDeadline(game, {
    ...appendGameLog(game, gameLogEntry(game, 'P', `${seatOf(game, playerId)}${seatOf(game, recipientId)}`)),
    currentTurn: recipientId,
    turnActed: false,
    lastActivityAt: Date.now(),
    ...(resumesInactivePlayer(game, playerId) && { leftPlayer: null })
  }));

  return { success: true };
};

export const startDeclaration = onCall(callableOptions, async (request) => {
  const declareeId = requireAuth(request);
  const gameDocId = requireString(request.data?.gameDocId, 'gameDocId');

  await checkRateLimit(declareeId, 'game:startDeclaration');

  const gameRef = db.collection('games').doc(gameDocId);

  return await db.runTransaction(async (transaction) => {
    const game = await loadGame(transaction, gameRef);

    if (game.gameOver) {
      throw new HttpsError('failed-precondition', 'Game is already over');
    }
    if (game.declarePhase?.active) {
      throw new HttpsError('failed-precondition', 'A declaration is already in progress');
    }
    if (game.challengePhase?.active) {
      throw new HttpsError('failed-precondition', 'A challenge is in progress');
    }
    assertNotPaused(game, declareeId);
    if (!game.players.includes(declareeId)) {
      throw new HttpsError('permission-denied', 'You are not in this game');
    }

    const mode = game.declarationMode || 'own-turn';
    const declareeTeam = game.teams[declareeId];
    const currentTurnTeam = game.teams[game.currentTurn];

    if (!teamHasCards(game, otherTeam(declareeTeam))) {
      // Endgame (Pagat): the opponents are out of cards, so the player on turn must claim every
      // remaining half-suit alone, whatever the declaration mode, even holding no cards themselves
      if (game.currentTurn !== declareeId) {
        throw new HttpsError('failed-precondition', 'Only the player on turn declares the remaining half-suits');
      }
    } else {
      if (!isPlayerAlive(game, declareeId)) {
        throw new HttpsError('failed-precondition', 'You must have cards to declare');
      }
      // Check turn restrictions based on declaration mode
      if (mode === 'own-turn' && game.currentTurn !== declareeId) {
        throw new HttpsError('failed-precondition', 'You can only declare on your turn');
      }
      if (mode === 'team-turn' && declareeTeam !== currentTurnTeam) {
        throw new HttpsError('failed-precondition', 'You can only declare on your team\'s turn');
      }
      // mode === 'anytime' → no turn restriction
    }

    transaction.update(gameRef, withDeadline(game, {
      ...appendGameLog(game, gameLogEntry(game, 'S', seatOf(game, declareeId))),
      declarePhase: { active: true, declareeId },
      lastActivityAt: Date.now(),
      // Declaring counts as the team on turn acting (it ends the window for a challenge)
      ...(declareeTeam === currentTurnTeam && { turnActed: true }),
      ...(resumesInactivePlayer(game, declareeId) && { leftPlayer: null })
    }));

    return { success: true };
  });
});

export const abortDeclaration = onCall(callableOptions, async (request) => {
  const declareeId = requireAuth(request);
  const gameDocId = requireString(request.data?.gameDocId, 'gameDocId');

  await checkRateLimit(declareeId, 'game:abortDeclaration');

  const gameRef = db.collection('games').doc(gameDocId);

  return await db.runTransaction(async (transaction) => {
    const game = await loadGame(transaction, gameRef);

    if (!game.declarePhase?.active) {
      throw new HttpsError('failed-precondition', 'No declaration is in progress');
    }
    if (game.declarePhase.declareeId !== declareeId) {
      throw new HttpsError('permission-denied', 'You are not the active declaree');
    }
    if (game.declarePhase.selectedHalfSuit) {
      throw new HttpsError('failed-precondition', 'Cannot abort after selecting a half suit');
    }

    transaction.update(gameRef, withDeadline(game, {
      ...appendGameLog(game, gameLogEntry(game, 'X', seatOf(game, declareeId))),
      declarePhase: null,
      lastActivityAt: Date.now()
    }));

    return { success: true };
  });
});

export const selectDeclarationHalfSuit = onCall(callableOptions, async (request) => {
  const declareeId = requireAuth(request);
  const gameDocId = requireString(request.data?.gameDocId, 'gameDocId');
  const halfSuit = request.data?.halfSuit;
  if (!isValidHalfSuit(halfSuit)) {
    throw new HttpsError('invalid-argument', 'A valid halfSuit is required');
  }

  await checkRateLimit(declareeId, 'game:selectDeclarationHalfSuit');

  const gameRef = db.collection('games').doc(gameDocId);

  return await db.runTransaction(async (transaction) => {
    const game = await loadGame(transaction, gameRef);

    if (!game.declarePhase?.active) {
      throw new HttpsError('failed-precondition', 'No declaration is in progress');
    }
    if (game.declarePhase.declareeId !== declareeId) {
      throw new HttpsError('permission-denied', 'You are not the active declaree');
    }
    assertNotPaused(game, declareeId);
    if (game.declarePhase.selectedHalfSuit) {
      throw new HttpsError('failed-precondition', 'Half suit has already been selected');
    }
    if (game.completedHalfsuits.includes(halfSuit)) {
      throw new HttpsError('failed-precondition', 'This halfsuit has already been completed');
    }

    // You always declare your own team's cards (challenges preset the team themselves)
    transaction.update(gameRef, withDeadline(game, {
      ...appendGameLog(game, gameLogEntry(game, 'H', `${seatOf(game, declareeId)}${encodeHalfSuit(halfSuit)}`)),
      'declarePhase.selectedHalfSuit': halfSuit,
      'declarePhase.selectedTeam': game.teams[declareeId],
      lastActivityAt: Date.now(),
      ...(resumesInactivePlayer(game, declareeId) && { leftPlayer: null })
    }));

    return { success: true };
  });
});

export const selectDeclarationTeam = onCall(callableOptions, async (request) => {
  const declareeId = requireAuth(request);
  const gameDocId = requireString(request.data?.gameDocId, 'gameDocId');
  const team = request.data?.team;
  if (team !== 0 && team !== 1) {
    throw new HttpsError('invalid-argument', 'team must be 0 or 1');
  }

  await checkRateLimit(declareeId, 'game:selectDeclarationTeam');

  const gameRef = db.collection('games').doc(gameDocId);

  return await db.runTransaction(async (transaction) => {
    const game = await loadGame(transaction, gameRef);

    if (!game.declarePhase?.active) {
      throw new HttpsError('failed-precondition', 'No declaration is in progress');
    }
    if (game.declarePhase.declareeId !== declareeId) {
      throw new HttpsError('permission-denied', 'You are not the active declaree');
    }
    assertNotPaused(game, declareeId);
    if (!game.declarePhase.selectedHalfSuit) {
      throw new HttpsError('failed-precondition', 'Half suit must be selected first');
    }
    if (game.declarePhase.selectedTeam !== undefined) {
      if (game.declarePhase.selectedTeam === team) return { success: true };
      throw new HttpsError('failed-precondition', 'Team has already been selected');
    }
    if (team !== game.teams[declareeId]) {
      throw new HttpsError('failed-precondition', 'You can only declare for your own team');
    }

    transaction.update(gameRef, withDeadline(game, {
      'declarePhase.selectedTeam': team,
      lastActivityAt: Date.now()
    }));

    return { success: true };
  });
});

export const finishDeclaration = onCall(callableOptions, async (request) => {
  const declareeId = requireAuth(request);
  const gameDocId = requireString(request.data?.gameDocId, 'gameDocId');
  const { halfSuit, team, assignments } = request.data ?? {};

  if (!isValidHalfSuit(halfSuit)) {
    throw new HttpsError('invalid-argument', 'A valid halfSuit is required');
  }
  if (team !== 0 && team !== 1) {
    throw new HttpsError('invalid-argument', 'team must be 0 or 1');
  }
  if (!assignments || typeof assignments !== 'object') {
    throw new HttpsError('invalid-argument', 'assignments is required');
  }

  await checkRateLimit(declareeId, 'game:finishDeclaration');

  const gameRef = db.collection('games').doc(gameDocId);

  await db.runTransaction(async (transaction) => {
    const game = await loadGame(transaction, gameRef);
    return resolveDeclaration(transaction, gameRef, game, declareeId, halfSuit, team, assignments);
  });

  return { success: true };
});

const resolveDeclaration = async (
  transaction: Transaction, gameRef: DocumentReference, game: Game,
  declareeId: string, halfSuit: string, team: Team, assignments: Record<string, unknown>
) => {
  const phase = game.declarePhase;

  if (!phase?.active || phase.declareeId !== declareeId) {
    throw new HttpsError('failed-precondition', 'You are not the active declaree');
  }
  assertNotPaused(game, declareeId);
  if (game.gameOver) {
    throw new HttpsError('failed-precondition', 'Game is already over');
  }
  if (phase.selectedHalfSuit && phase.selectedHalfSuit !== halfSuit) {
    throw new HttpsError('failed-precondition', 'Declaration does not match the selected half-suit');
  }
  if (team !== (phase.selectedTeam ?? game.teams[declareeId])) {
    throw new HttpsError('failed-precondition', 'Declaration does not match the selected team');
  }
  if (game.completedHalfsuits.includes(halfSuit)) {
    throw new HttpsError('failed-precondition', 'This halfsuit has already been completed');
  }

  const cardsInHalfSuit = getAllCardsInHalfSuit(halfSuit);
  const teamPlayers = getTeamPlayers(game, team);
  const claimed = assignments;

  for (const card of cardsInHalfSuit) {
    const assignee = claimed[getCardKey(card)];
    if (assignee === undefined) {
      throw new HttpsError('failed-precondition', 'You must assign all cards in the halfsuit');
    }
    if (typeof assignee !== 'string' || !teamPlayers.includes(assignee)) {
      throw new HttpsError('failed-precondition', 'All cards must be assigned to players on the selected team');
    }
  }

  const hands = await readHands(transaction, gameRef, game, game.players);

  // Does the claimed team actually hold the whole half-suit, and did the declaree place every card?
  const claimedTeamHoldsAll = cardsInHalfSuit.every(card => teamPlayers.some(p => hasCard(hands[p], card)));
  const allCorrect = cardsInHalfSuit.every(card => hasCard(hands[claimed[getCardKey(card)] as string], card));

  // The half-suit leaves play either way
  const changedHands: { [playerId: string]: Card[] } = {};
  for (const playerId of game.players) {
    if (hands[playerId].some(c => c.halfSuit === halfSuit)) {
      changedHands[playerId] = hands[playerId].filter(c => c.halfSuit !== halfSuit);
    }
  }

  const declareeTeam = game.teams[declareeId];
  const updatedScores = { ...game.scores };
  const points = (game.highSuitsDouble && halfSuit.startsWith('high-')) ? 2 : 1;

  // Scoring:
  // - Correct declaration → declaring team scores
  // - Claimed team is missing a card → opposing team scores
  // - Claimed team has all cards but wrong distribution:
  //   - harshDeclarations ON (default): opposing team scores
  //   - harshDeclarations OFF: cancelled (neither scores)
  // - Challenger naming the challenged team's cards: any mistake → challenged team scores
  const declaringOpponentsCards = team !== declareeTeam;
  if (allCorrect) {
    updatedScores[declareeTeam] += points;
  } else if (!claimedTeamHoldsAll || declaringOpponentsCards || game.harshDeclarations !== false) {
    updatedScores[otherTeam(declareeTeam)] += points;
  }
  const isForfeit = !allCorrect && claimedTeamHoldsAll && !declaringOpponentsCards && game.harshDeclarations === false;

  const completedHalfsuits = [...game.completedHalfsuits, halfSuit];
  const gameOver = computeGameOver(game, updatedScores, completedHalfsuits.length);

  // Read the lobby (still before any writes) only when this declaration ends the game
  const creditLobbyWin = gameOver ? await prepareLobbyWin(transaction, game) : null;
  if (gameOver && creditLobbyWin) creditLobbyWin(gameOver.winner);

  const declaration: Declaration = {
    declareeId,
    halfSuit,
    team,
    assignments: Object.fromEntries(cardsInHalfSuit.map(card => [getCardKey(card), claimed[getCardKey(card)] as string])),
    correct: allCorrect,
    forfeit: isForfeit,
    timestamp: new Date()
  };

  const outcome = allCorrect ? 'c' : isForfeit ? 'x' : 'o';
  const claimedSeats = cardsInHalfSuit.map(card => seatOf(game, claimed[getCardKey(card)] as string)).join('');
  const declarationEntries = [
    gameLogEntry(game, 'D', `${seatOf(game, declareeId)}${encodeHalfSuit(halfSuit)}${team}${outcome}${claimedSeats}`),
    ...(gameOver ? [gameLogEntry(game, 'E', gameOver.winner === null ? 't' : String(gameOver.winner))] : [])
  ];

  transaction.update(gameRef, withDeadline(game, {
    ...writeHands(transaction, gameRef, game, changedHands),
    ...appendGameLog(game, ...declarationEntries),
    scores: updatedScores,
    completedHalfsuits,
    declarations: [...game.declarations, declaration],
    declarePhase: null,
    challengePhase: null, // Clear challenge phase after declaration completes
    // A normal declaration counts as acting. Answering a challenge leaves the turn fresh.
    turnActed: game.turnActed ?? false,
    gameOver,
    lastActivityAt: Date.now(),
    ...(resumesInactivePlayer(game, declareeId) && { leftPlayer: null })
  }));
};

// ============== CHALLENGE MODE FUNCTIONS ==============

// Everyone who hasn't answered passes (the response window has closed)
const passUnanswered = (challenge: ChallengePhase): ChallengePhase['responses'] =>
  Object.fromEntries(Object.entries(challenge.responses).map(([playerId, response]) => [playerId, response ?? 'pass']));

const allChallengedPassed = (responses: ChallengePhase['responses']): boolean =>
  Object.values(responses).every(r => r === 'pass');

// The challenger declares the challenged team's cards
const challengerDeclarePhase = (challenge: ChallengePhase): Game['declarePhase'] => ({
  active: true,
  declareeId: challenge.challengerId,
  selectedHalfSuit: challenge.selectedHalfSuit,
  selectedTeam: challenge.challengedTeam
});

// Records responses; once every challenged player has passed, the challenger must name where the cards are.
const challengeResponseUpdate = (
  challenge: ChallengePhase,
  responses: ChallengePhase['responses']
): Record<string, unknown> => {
  if (!allChallengedPassed(responses)) {
    return { 'challengePhase.responses': responses };
  }
  return {
    'challengePhase.responses': responses,
    'challengePhase.challengerMustDeclare': true,
    declarePhase: challengerDeclarePhase(challenge)
  };
};

export const startChallenge = onCall(callableOptions, async (request) => {
  const challengerId = requireAuth(request);
  const gameDocId = requireString(request.data?.gameDocId, 'gameDocId');
  const halfSuit = request.data?.halfSuit;
  if (!isValidHalfSuit(halfSuit)) {
    throw new HttpsError('invalid-argument', 'A valid halfSuit is required');
  }

  await checkRateLimit(challengerId, 'game:startChallenge');

  const gameRef = db.collection('games').doc(gameDocId);

  return await db.runTransaction(async (transaction) => {
    const game = await loadGame(transaction, gameRef);

    // Validate challenge conditions
    if (!game.challengeMode) {
      throw new HttpsError('failed-precondition', 'Challenge mode is not enabled');
    }
    if (game.gameOver) {
      throw new HttpsError('failed-precondition', 'Game is already over');
    }
    if (game.declarePhase?.active) {
      throw new HttpsError('failed-precondition', 'A declaration is in progress');
    }
    if (game.challengePhase?.active) {
      throw new HttpsError('failed-precondition', 'A challenge is already in progress');
    }
    if (game.leftPlayer) {
      throw new HttpsError('failed-precondition', 'Game is paused - a player has left');
    }
    if (!game.players.includes(challengerId)) {
      throw new HttpsError('permission-denied', 'You are not in this game');
    }
    // The team whose turn it is gets challenged
    const challengedTeam = game.teams[game.currentTurn];
    if (game.teams[challengerId] === challengedTeam) {
      throw new HttpsError('failed-precondition', 'You can only challenge the opposing team on their turn');
    }
    if (game.turnActed) {
      throw new HttpsError('failed-precondition', 'Cannot challenge after opponent has acted');
    }
    if (!isPlayerAlive(game, challengerId)) {
      throw new HttpsError('failed-precondition', 'You must have cards to challenge');
    }
    if (game.completedHalfsuits.includes(halfSuit)) {
      throw new HttpsError('failed-precondition', 'This half-suit has already been completed');
    }

    // Players without cards can't declare, so they pass automatically
    const responses: ChallengePhase['responses'] = {};
    for (const playerId of getTeamPlayers(game, challengedTeam)) {
      responses[playerId] = isPlayerAlive(game, playerId) ? null : 'pass';
    }

    const challenge: ChallengePhase = {
      active: true,
      challengerId,
      challengedTeam,
      selectedHalfSuit: halfSuit,
      responses,
      startedAt: Date.now()
    };
    const everyonePassed = allChallengedPassed(responses);

    transaction.update(gameRef, withDeadline(game, {
      ...appendGameLog(game, gameLogEntry(game, 'C', `${seatOf(game, challengerId)}${encodeHalfSuit(halfSuit)}`)),
      challengePhase: everyonePassed ? { ...challenge, challengerMustDeclare: true } : challenge,
      ...(everyonePassed && { declarePhase: challengerDeclarePhase(challenge) }),
      lastActivityAt: Date.now()
    }));

    return { success: true };
  });
});

export const abortChallenge = onCall(callableOptions, async (request) => {
  const challengerId = requireAuth(request);
  const gameDocId = requireString(request.data?.gameDocId, 'gameDocId');

  await checkRateLimit(challengerId, 'game:abortChallenge');

  const gameRef = db.collection('games').doc(gameDocId);

  return await db.runTransaction(async (transaction) => {
    const game = await loadGame(transaction, gameRef);

    if (!game.challengePhase?.active) {
      throw new HttpsError('failed-precondition', 'No challenge is in progress');
    }
    if (game.challengePhase.challengerId !== challengerId) {
      throw new HttpsError('permission-denied', 'You are not the challenger');
    }
    if (game.declarePhase?.active) {
      throw new HttpsError('failed-precondition', 'Cannot abort after someone has responded');
    }

    // Can only abort if no one has responded yet (automatic passes don't count)
    const hasAnyResponse = Object.entries(game.challengePhase.responses)
      .some(([playerId, response]) => response !== null && isPlayerAlive(game, playerId));
    if (hasAnyResponse) {
      throw new HttpsError('failed-precondition', 'Cannot abort after someone has responded');
    }

    transaction.update(gameRef, withDeadline(game, {
      challengePhase: null,
      lastActivityAt: Date.now()
    }));

    return { success: true };
  });
});

export const respondToChallenge = onCall(callableOptions, async (request) => {
  const playerId = requireAuth(request);
  const gameDocId = requireString(request.data?.gameDocId, 'gameDocId');
  const response = request.data?.response;
  if (response !== 'pass' && response !== 'declare') {
    throw new HttpsError('invalid-argument', 'response must be "pass" or "declare"');
  }

  await checkRateLimit(playerId, 'game:respondToChallenge');

  const gameRef = db.collection('games').doc(gameDocId);

  return await db.runTransaction(async (transaction) => {
    const game = await loadGame(transaction, gameRef);
    const challenge = game.challengePhase;

    if (!challenge?.active) {
      throw new HttpsError('failed-precondition', 'No challenge is in progress');
    }
    if (game.gameOver) {
      throw new HttpsError('failed-precondition', 'Game is already over');
    }
    if (game.teams[playerId] !== challenge.challengedTeam) {
      throw new HttpsError('permission-denied', 'You are not on the challenged team');
    }
    if (challenge.declareRaceWinner || game.declarePhase?.active) {
      throw new HttpsError('failed-precondition', 'Another player is already declaring');
    }
    if (challenge.responses[playerId] !== null) {
      throw new HttpsError('failed-precondition', 'You have already responded');
    }
    if (Date.now() - challenge.startedAt >= CHALLENGE_TIMEOUT_MS) {
      // Too late: the window has closed, so close the challenge instead of taking the answer
      transaction.update(gameRef, withDeadline(game, {
        ...challengeResponseUpdate(challenge, passUnanswered(challenge)),
        ...appendGameLog(game, gameLogEntry(game, 'T')),
        lastActivityAt: Date.now()
      }));
      return { success: false, error: 'The challenge has timed out' };
    }

    const updatedResponses = { ...challenge.responses };

    if (response === 'declare') {
      if (!isPlayerAlive(game, playerId)) {
        throw new HttpsError('failed-precondition', 'You must have cards to declare');
      }

      // This player wins the race to declare
      updatedResponses[playerId] = 'declare';

      transaction.update(gameRef, withDeadline(game, {
        ...appendGameLog(game, gameLogEntry(game, 'R', `${seatOf(game, playerId)}d`)),
        'challengePhase.responses': updatedResponses,
        'challengePhase.declareRaceWinner': playerId,
        declarePhase: {
          active: true,
          declareeId: playerId,
          selectedHalfSuit: challenge.selectedHalfSuit,
          selectedTeam: challenge.challengedTeam
        },
        lastActivityAt: Date.now()
      }));
    } else {
      updatedResponses[playerId] = 'pass';
      transaction.update(gameRef, withDeadline(game, {
        ...challengeResponseUpdate(challenge, updatedResponses),
        ...appendGameLog(game, gameLogEntry(game, 'R', `${seatOf(game, playerId)}p`)),
        lastActivityAt: Date.now()
      }));
    }

    return { success: true };
  });
});

export type ChallengeTimeoutResult = 'resolved' | 'not-due' | 'nothing-to-resolve' | 'not-a-player' | 'not-found';

// Closes a challenge whose 30-second response window has run out: everyone who hasn't answered
// passes, so the challenger must now declare. Transactional and safe to repeat; used by the
// resolveChallengeTimeout callable and by the scheduler.
export const resolveExpiredChallenge = async (gameDocId: string, requesterId?: string): Promise<ChallengeTimeoutResult> => {
  const gameRef = db.collection('games').doc(gameDocId);
  return db.runTransaction(async (transaction) => {
    const gameSnap = await transaction.get(gameRef);
    if (!gameSnap.exists) return 'not-found';
    const game = { id: gameSnap.id, ...gameSnap.data() } as Game;
    const challenge = game.challengePhase;

    if (requesterId && !game.players.includes(requesterId)) return 'not-a-player';
    if (!challenge?.active || game.declarePhase?.active || game.gameOver) return 'nothing-to-resolve';
    if (Date.now() - challenge.startedAt < CHALLENGE_TIMEOUT_MS) return 'not-due';

    transaction.update(gameRef, withDeadline(game, {
      ...challengeResponseUpdate(challenge, passUnanswered(challenge)),
      ...appendGameLog(game, gameLogEntry(game, 'T')),
      lastActivityAt: Date.now()
    }));
    return 'resolved';
  });
};

// Any player can close a challenge whose response window has run out.
export const resolveChallengeTimeout = onCall(callableOptions, async (request) => {
  const userId = requireAuth(request);
  const gameDocId = requireString(request.data?.gameDocId, 'gameDocId');

  await checkRateLimit(userId, 'game:resolveChallengeTimeout');

  switch (await resolveExpiredChallenge(gameDocId, userId)) {
    case 'resolved':
      return { success: true, resolved: true };
    case 'nothing-to-resolve':
      return { success: true, resolved: false };
    case 'not-due':
      throw new HttpsError('failed-precondition', 'The challenge has not timed out yet');
    case 'not-a-player':
      throw new HttpsError('permission-denied', 'You are not in this game');
    case 'not-found':
      throw new HttpsError('not-found', 'Game not found');
  }
});

// The adapter is the only place the decision engine meets game documents.
// Cards are numbered in groups of six, in the same order as declaration owners.
const botDeck = ALL_HALF_SUITS.flatMap(getAllCardsInHalfSuit);
const botCardIds = new Map(botDeck.map((card, i) => [getCardKey(card), i]));
const botCardId = (card: Card): number => botCardIds.get(getCardKey(card))!;

const recentMisses = (log: string[] = []): number => {
  let misses = 0;
  for (let i = log.length - 1; i >= 0; i--) {
    const type = log[i].match(/[A-Z]/)?.[0];
    if (type === 'D' || (type === 'A' && log[i].endsWith('1'))) break;
    if (type === 'A') misses++;
  }
  return misses;
};

const observation = (game: Game, botId: string, hand: Card[]): BotView => ({
  seat: game.players.indexOf(botId),
  hand: hand.map(botCardId),
  counts: game.players.map(id => getHandCount(game, id)),
  turns: game.turns.map(turn => ({
    asker: game.players.indexOf(turn.askerId),
    target: game.players.indexOf(turn.targetId),
    card: botCardId(turn.card),
    success: turn.success
  })),
  active: ALL_HALF_SUITS.flatMap((s, i) => game.completedHalfsuits.includes(s) ? [] : [i]),
  scores: [game.scores[0], game.scores[1]],
  bluffQuestions: !!game.bluffQuestions,
  highSuitsDouble: !!game.highSuitsDouble,
  harshDeclarations: game.harshDeclarations !== false,
  stall: recentMisses(game.log)
});

// Complete a bot's declaration atomically. Record the same start/selection or
// challenge response as a human, without leaving a dialog waiting for a bot.
const declareForBot = async (
  transaction: Transaction, gameRef: DocumentReference, game: Game,
  botId: string, halfSuit: string, owners: number[]
) => {
  const team = game.teams[botId];
  const seat = seatOf(game, botId);
  const responding = game.challengePhase?.active;
  const entries = responding
    ? [gameLogEntry(game, 'R', seat + 'd')]
    : [gameLogEntry(game, 'S', seat), gameLogEntry(game, 'H', seat + encodeHalfSuit(halfSuit))];
  const assignments = Object.fromEntries(getAllCardsInHalfSuit(halfSuit).map((card, i) =>
    [getCardKey(card), game.players[owners[i]]]
  ));
  await resolveDeclaration(transaction, gameRef, {
    ...game,
    ...appendGameLog(game, ...entries),
    declarePhase: { active: true, declareeId: botId, selectedHalfSuit: halfSuit, selectedTeam: team },
    turnActed: responding ? game.turnActed : true
  }, botId, halfSuit, team, assignments);
};

// A seated client can wake the game, never choose a bot, its move or its hand.
// Retried requests and competing tabs must reference the same unchanged log.
export const advanceBot = onCall(callableOptions, async (request) => {
  const uid = requireAuth(request);
  const gameDocId = requireString(request.data?.gameDocId, 'gameDocId');
  const expectedLogLength = request.data?.expectedLogLength;
  if (!Number.isSafeInteger(expectedLogLength) || expectedLogLength < 0) {
    throw new HttpsError('invalid-argument', 'Expected the game log length');
  }
  await checkRateLimit(uid, 'game:advanceBot');
  const gameRef = db.collection('games').doc(gameDocId);

  return db.runTransaction(async transaction => {
    const game = await loadGame(transaction, gameRef);
    if (!game.players.includes(uid) || game.bots?.[uid]) {
      throw new HttpsError('permission-denied', 'You are not a player in this game');
    }
    if (!game.bots || game.gameOver || game.leftPlayer || game.declarePhase?.active ||
        (game.log?.length ?? 0) !== expectedLogLength) return { advanced: false };

    const challenge = game.challengePhase?.active ? game.challengePhase : null;
    const botId = challenge
      ? game.players.find(id => game.bots?.[id] && challenge.responses[id] === null)
      : game.currentTurn;
    if (!botId || !game.bots[botId]) return { advanced: false };

    // Give people time to read the previous play and to challenge a fresh turn.
    const pause = !challenge && game.challengeMode && !game.turnActed ? 2200 : 1100;
    const retryAfterMs = game.lastActivityAt + pause - Date.now();
    if (retryAfterMs > 0) return { advanced: false, retryAfterMs };

    const [lobbySnap, handSnap] = await transaction.getAll(
      db.collection('lobbies').doc(game.gameId), handRef(gameRef, botId)
    );
    const lobby = lobbySnap.data();
    if (!lobby || lobby.onGoingGame !== game.id || (lobby.uuid || game.gameId) !== game.lobbyUuid ||
        !lobby.players.includes(uid)) return { advanced: false };

    const hand = (handSnap.data()?.cards ?? []) as Card[];
    if (hand.length !== getHandCount(game, botId)) {
      throw new HttpsError('failed-precondition', 'Bot hand is unavailable');
    }
    const view = observation(game, botId, hand);
    const level = game.bots[botId].level;
    if (challenge) {
      const expired = Date.now() - challenge.startedAt >= CHALLENGE_TIMEOUT_MS;
      const suit = challenge.selectedHalfSuit;
      const owners = expired ? null : knownDeclaration(view, level, ALL_HALF_SUITS.indexOf(suit));
      if (owners) {
        await declareForBot(transaction, gameRef, game, botId, suit, owners);
      } else {
        const responses = expired ? passUnanswered(challenge) : { ...challenge.responses, [botId]: 'pass' as const };
        const event = expired ? gameLogEntry(game, 'T') : gameLogEntry(game, 'R', seatOf(game, botId) + 'p');
        transaction.update(gameRef, withDeadline(game, {
          ...challengeResponseUpdate(challenge, responses),
          ...appendGameLog(game, event),
          lastActivityAt: Date.now()
        }));
      }
    } else {
      const move = decide(view, level);
      switch (move.kind) {
        case 'ask':
          await applyAsk(transaction, gameRef, game, botId, game.players[move.target], botDeck[move.card], hand);
          break;
        case 'pass':
          applyPass(transaction, gameRef, game, botId, game.players[move.target]);
          break;
        case 'declare':
          await declareForBot(transaction, gameRef, game, botId, ALL_HALF_SUITS[move.halfSuit], move.owners);
          break;
      }
    }
    return { advanced: true };
  });
});

export const voteForReplay = onCall(callableOptions, async (request) => {
  const playerId = requireAuth(request);
  const gameDocId = requireString(request.data?.gameDocId, 'gameDocId');

  await checkRateLimit(playerId, 'game:voteForReplay');

  const gameRef = db.collection('games').doc(gameDocId);

  const replayed = await db.runTransaction(async (transaction) => {
    const game = await loadGame(transaction, gameRef);

    if (!game.gameOver) {
      throw new HttpsError('failed-precondition', 'Game is not over');
    }
    if (!game.players.includes(playerId)) {
      throw new HttpsError('permission-denied', 'You are not in this game');
    }
    if (game.replayVotes.includes(playerId)) {
      return false;
    }

    const lobbyRef = db.collection('lobbies').doc(game.gameId);
    const lobbySnap = await transaction.get(lobbyRef);
    if (!lobbySnap.exists) {
      throw new HttpsError('not-found', 'Lobby not found');
    }

    const lobbyData = lobbySnap.data() as {
      createdBy: string; onGoingGame: string | null; players: string[]; teams: { [playerId: string]: Team | null };
      log?: string[]; logUsers?: string[]; logT0?: number; createdAt?: unknown;
    };
    if (lobbyData.onGoingGame !== game.id) {
      // A replay (or return to lobby) already happened
      return false;
    }

    // The rematch is played by whoever is in the lobby now (people may have left since)
    const updatedReplayVotes = [...game.replayVotes, playerId];
    const nonHostPlayers = lobbyData.players.filter(p => p !== lobbyData.createdBy && !game.bots?.[p]);
    const allNonHostVoted = nonHostPlayers.every(p => updatedReplayVotes.includes(p));

    transaction.update(gameRef, withDeadline(game, {
      replayVotes: updatedReplayVotes,
      ...appendGameLog(game, gameLogEntry(game, 'V', seatOf(game, playerId)))
    }));

    const rematchTeams: { [pid: string]: Team } = {};
    for (const pid of lobbyData.players) {
      const team = lobbyData.teams[pid];
      if (team === 0 || team === 1) rematchTeams[pid] = team;
    }
    const teamSizes = [0, 1].map(team => lobbyData.players.filter(pid => rematchTeams[pid] === team).length);
    const rosterReady = Object.keys(rematchTeams).length === lobbyData.players.length &&
      teamSizes[0] === teamSizes[1] && lobbyData.players.length >= MIN_PLAYERS;

    // Without a full, even roster the host has to sort teams out in the lobby first
    if (!allNonHostVoted || !rosterReady) {
      return false;
    }

    const newGameDocId = createGameInTransaction(
      transaction, game.gameId, lobbyData.players, rematchTeams, game.lobbyUuid, getGameOptions(game)
    );
    const lobbyLog = lobbyLogger(lobbyData);
    lobbyLog.add('M', newGameDocId);
    transaction.update(lobbyRef, {
      status: 'playing',
      onGoingGame: newGameDocId,
      ...lobbyActivityFields('playing'),
      ...lobbyLog.fields()
    });
    return true;
  });

  if (replayed) {
    await archiveGameById(gameDocId);
  }

  return { success: true, shouldReplay: replayed };
});

export const leaveGame = onCall(callableOptions, async (request) => {
  const playerId = requireAuth(request);
  const gameDocId = requireString(request.data?.gameDocId, 'gameDocId');

  await checkRateLimit(playerId, 'game:leaveGame');

  const gameRef = db.collection('games').doc(gameDocId);

  return await db.runTransaction(async (transaction) => {
    const game = await loadGame(transaction, gameRef);

    if (!game.players.includes(playerId)) {
      throw new HttpsError('permission-denied', 'You are not in this game');
    }
    if (game.gameOver) {
      throw new HttpsError('failed-precondition', 'Game is already over');
    }
    if (game.leftPlayer) {
      throw new HttpsError('failed-precondition', 'A player has already left');
    }

    transaction.update(gameRef, withDeadline(game, {
      ...appendGameLog(game, gameLogEntry(game, 'L', seatOf(game, playerId))),
      leftPlayer: {
        odId: playerId,
        odAt: Date.now(),
        reason: 'left'
      }
    }));

    return { success: true };
  });
});

export const returnToGame = onCall(callableOptions, async (request) => {
  const playerId = requireAuth(request);
  const gameDocId = requireString(request.data?.gameDocId, 'gameDocId');

  await checkRateLimit(playerId, 'game:returnToGame');

  const gameRef = db.collection('games').doc(gameDocId);

  return await db.runTransaction(async (transaction) => {
    const game = await loadGame(transaction, gameRef);

    if (!game.leftPlayer) {
      throw new HttpsError('failed-precondition', 'No player has left');
    }
    if (game.leftPlayer.odId !== playerId) {
      throw new HttpsError('permission-denied', 'You are not the player who left');
    }
    if (game.gameOver) {
      throw new HttpsError('failed-precondition', 'Game is already over');
    }

    const elapsed = Date.now() - game.leftPlayer.odAt;
    if (elapsed >= LEAVE_TIMEOUT_SECONDS * 1000) {
      throw new HttpsError('failed-precondition', 'Return timeout has expired');
    }

    transaction.update(gameRef, withDeadline(game, {
      ...appendGameLog(game, gameLogEntry(game, 'B', seatOf(game, playerId))),
      leftPlayer: null,
      lastActivityAt: Date.now()
    }));

    return { success: true };
  });
});

// Called by players' clients when the leave countdown runs out.
export const forfeitGame = onCall(callableOptions, async (request) => {
  const userId = requireAuth(request);
  const gameDocId = requireString(request.data?.gameDocId, 'gameDocId');

  await checkRateLimit(userId, 'game:forfeitGame');

  const result = await endGameByForfeit(gameDocId, 'forfeit', {
    requesterId: userId,
    minElapsedMs: LEAVE_TIMEOUT_SECONDS * 1000
  });

  switch (result) {
    case 'ended':
    case 'already-over': // another player's client got there first
      return { success: true };
    case 'not-found':
      throw new HttpsError('not-found', 'Game not found');
    case 'not-a-player':
      throw new HttpsError('permission-denied', 'You are not in this game');
    case 'no-left-player':
      throw new HttpsError('failed-precondition', 'No player has left');
    case 'too-early':
      throw new HttpsError('failed-precondition', 'The player still has time to return');
  }
});

// Scheduled sweep of game deadlines, every 5 minutes. Every game write keeps `deadlineAt` current
// (withDeadline), so this reads only games whose deadline has passed: an unanswered challenge (30s),
// a running leave/inactivity countdown (60s), or a game idle for an hour. That's a single-field
// range query, so no composite index. Each action re-reads the game in its own transaction, so a
// move made since the query wins. Work per run is capped to stay within the Cloudflare Workers free
// plan's 50 outbound requests per run; anything left over is picked up 5 minutes later.
const MAX_GAMES_PER_SWEEP = 10;

type GameDocSnapshot = { id: string; ref: DocumentReference; data(): unknown };
type SweepResult = 'forfeited' | 'challenge-resolved' | 'countdown-started' | 'deadline-updated' | 'skipped';

// Rewrites a missing or stale `deadlineAt` (games from before it existed, or finished games)
const refreshDeadline = (gameRef: DocumentReference): Promise<boolean> =>
  db.runTransaction(async (transaction) => {
    const snap = await transaction.get(gameRef);
    if (!snap.exists) return false;
    const game = { id: snap.id, ...snap.data() } as Game & { deadlineAt?: number };
    const deadlineAt = gameDeadlineAt(game);
    if (game.deadlineAt === (deadlineAt ?? undefined)) return false;
    transaction.update(gameRef, { deadlineAt: deadlineAt ?? FieldValue.delete() });
    return true;
  });

// Starts the 60s countdown for whoever an idle game is waiting on: the declaree mid-declaration,
// otherwise the player whose turn it is
const startInactivityCountdown = (gameRef: DocumentReference, now: number): Promise<boolean> =>
  db.runTransaction(async (transaction) => {
    const snap = await transaction.get(gameRef);
    if (!snap.exists) return false;
    const game = { id: snap.id, ...snap.data() } as Game;
    if (game.gameOver || game.leftPlayer) return false;
    if (game.challengePhase?.active && !game.declarePhase?.active) return false;
    const deadline = gameDeadlineAt(game);
    if (deadline === null || deadline > now) return false;
    const waitingOn = (game.declarePhase?.active && game.declarePhase.declareeId) || game.currentTurn;
    transaction.update(gameRef, withDeadline(game, {
      leftPlayer: { odId: waitingOn, odAt: now, reason: 'inactive' },
      ...appendGameLog(game, gameLogEntry(game, 'I', seatOf(game, waitingOn)))
    }));
    return true;
  });

const sweepGame = async (gameDoc: GameDocSnapshot, now: number): Promise<SweepResult> => {
  const game = { id: gameDoc.id, ...(gameDoc.data() as object) } as Game;
  const deadline = gameDeadlineAt(game);
  if (game.gameOver || deadline === null || deadline > now) {
    return (await refreshDeadline(gameDoc.ref)) ? 'deadline-updated' : 'skipped';
  }
  if (game.leftPlayer) {
    const result = await endGameByForfeit(game.id, 'abandoned', { minElapsedMs: LEAVE_TIMEOUT_SECONDS * 1000 });
    return result === 'ended' ? 'forfeited' : 'skipped';
  }
  if (game.challengePhase?.active && !game.declarePhase?.active) {
    return (await resolveExpiredChallenge(game.id)) === 'resolved' ? 'challenge-resolved' : 'skipped';
  }
  return (await startInactivityCountdown(gameDoc.ref, now)) ? 'countdown-started' : 'skipped';
};

export const checkInactiveGames = onSchedule('every 5 minutes', async () => {
  const now = Date.now();
  const due = await db.collection('games').where('deadlineAt', '<=', now).get();
  let candidates: GameDocSnapshot[] = due.docs;

  // Once an hour, also pick up unfinished games with no deadlineAt (started before it existed);
  // their first sweep gives them one
  if (new Date(now).getUTCMinutes() < 5) {
    const unfinished = await db.collection('games').where('gameOver', '==', null).get();
    const missing = unfinished.docs.filter(doc => (doc.data() as { deadlineAt?: number }).deadlineAt === undefined);
    candidates = candidates.concat(missing);
  }

  for (const gameDoc of candidates.slice(0, MAX_GAMES_PER_SWEEP)) {
    try {
      const result = await sweepGame(gameDoc, now);
      if (result !== 'skipped') console.log(`Game ${gameDoc.id}: ${result}`);
    } catch (error) {
      console.error(`Failed to sweep game ${gameDoc.id}:`, error);
    }
  }
});
