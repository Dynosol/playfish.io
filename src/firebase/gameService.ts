import type { BotRoster } from '@/types/bots';
import {
  doc,
  onSnapshot,
  getDoc
} from 'firebase/firestore';
import { db } from './config';
import {
  callAskForCard,
  callPassTurnToTeammate,
  callStartDeclaration,
  callAbortDeclaration,
  callSelectDeclarationHalfSuit,
  callSelectDeclarationTeam,
  callFinishDeclaration,
  callVoteForReplay,
  callLeaveGame,
  callReturnToGame,
  callForfeitGame,
  callStartChallenge,
  callAbortChallenge,
  callRespondToChallenge,
  callResolveChallengeTimeout
} from './functionsClient';

export interface Card {
  suit: 'spades' | 'hearts' | 'diamonds' | 'clubs';
  rank: 'A' | '2' | '3' | '4' | '5' | '6' | '7' | '9' | '10' | 'J' | 'Q' | 'K';
  halfSuit: 'low-spades' | 'high-spades' | 'low-hearts' | 'high-hearts' |
            'low-diamonds' | 'high-diamonds' | 'low-clubs' | 'high-clubs';
}

export interface Turn {
  askerId: string;
  targetId: string;
  card: Card;
  success: boolean;
  timestamp: Date;
}

export interface Declaration {
  declareeId: string;
  halfSuit: Card['halfSuit'];
  team: 0 | 1;
  assignments: { [cardKey: string]: string };
  correct: boolean;
  forfeit?: boolean; // true if team had all cards but wrong distribution (neither team scores)
  timestamp: Date;
}

export interface DeclarePhase {
  active: boolean;
  declareeId: string | null;
  selectedHalfSuit?: Card['halfSuit'];
  selectedTeam?: 0 | 1;
}

export interface LeftPlayer {
  odId: string;
  odAt: number; // timestamp when player left
  reason?: 'left' | 'inactive'; // why the player is marked as left
}

export interface ChallengePhase {
  active: boolean;
  challengerId: string;
  challengedTeam: 0 | 1;
  selectedHalfSuit: Card['halfSuit'];
  responses: { [playerId: string]: 'pass' | 'declare' | null };
  declareRaceWinner?: string;
  startedAt: number;
  challengerMustDeclare?: boolean;
}

export interface Game {
  bots?: BotRoster;
  log?: string[];
  id: string;
  uuid: string; // Unique game identifier (persists in historical collections)
  lobbyUuid: string; // Reference to the lobby's UUID
  gameId: string; // Lobby ID (word-based, can be reused)
  players: string[]; // Seat order: teams alternate around the table
  teams: { [playerId: string]: 0 | 1 };
  // Hands are private (games/{id}/hands/{uid}); the game doc only publishes how many cards each player holds.
  handCounts?: { [playerId: string]: number };
  // Legacy games kept every hand on the game doc
  playerHands?: { [playerId: string]: Card[] };
  currentTurn: string;
  turnOrder: string[];
  turns: Turn[];
  scores: { 0: number; 1: number };
  completedHalfsuits: Card['halfSuit'][];
  declarations: Declaration[];
  declarePhase: DeclarePhase | null;
  challengeMode?: boolean;
  turnActed?: boolean;
  challengePhase?: ChallengePhase | null;
  gameOver: { winner: 0 | 1 | null } | null; // winner null = tie
  endReason?: 'forfeit' | 'abandoned';
  replayVotes: string[];
  leftPlayer: LeftPlayer | null;
  createdAt: Date;
  lastActivityAt?: number; // timestamp of last action (for inactivity detection)
  bluffQuestions?: boolean; // allow asking for cards you already hold
  declarationMode?: 'own-turn' | 'team-turn' | 'anytime'; // who can declare when
  harshDeclarations?: boolean; // wrong distribution = opponent scores (default true)
  highSuitsDouble?: boolean; // high half-suits worth 2 points
}

export type GameActionResult = { success: boolean; error?: string };

export const LEAVE_TIMEOUT_SECONDS = 60;
export const CHALLENGE_TIMEOUT_SECONDS = 30;

export const getHalfSuitFromCard = (suit: Card['suit'], rank: Card['rank']): Card['halfSuit'] => {
  const lowRanks: Card['rank'][] = ['2', '3', '4', '5', '6', '7'];
  const isLow = lowRanks.includes(rank);
  const prefix = isLow ? 'low' : 'high';
  return `${prefix}-${suit}` as Card['halfSuit'];
};

export const getAllCardsInHalfSuit = (halfSuit: Card['halfSuit']): Card[] => {
  const [lowOrHigh, suit] = halfSuit.split('-') as [string, Card['suit']];
  const isLow = lowOrHigh === 'low';
  const ranksForHalfSuit: Card['rank'][] = isLow
    ? ['2', '3', '4', '5', '6', '7']
    : ['9', '10', 'J', 'Q', 'K', 'A'];

  return ranksForHalfSuit.map(rank => ({
    suit,
    rank,
    halfSuit: getHalfSuitFromCard(suit, rank)
  }));
};

export const getCardKey = (card: Card): string => {
  return `${card.suit}-${card.rank}`;
};

export const getHandCount = (game: Game, playerId: string): number =>
  game.handCounts?.[playerId] ?? game.playerHands?.[playerId]?.length ?? 0;

// How many cards every player holds, keyed by player id
export const getHandCounts = (game: Game): { [playerId: string]: number } =>
  Object.fromEntries(game.players.map(playerId => [playerId, getHandCount(game, playerId)]));

export const isPlayerAlive = (game: Game, playerId: string): boolean => getHandCount(game, playerId) > 0;

// `callback(null)` means the game doc doesn't exist; listener failures go to `onError` instead.
export const subscribeToGame = (
  gameId: string,
  callback: (game: Game | null) => void,
  onError?: (error: Error) => void
): (() => void) => {
  return onSnapshot(doc(db, 'games', gameId), (docSnapshot) => {
    if (docSnapshot.exists()) {
      const gameData = { id: docSnapshot.id, ...docSnapshot.data() } as Game;
      callback(gameData);
    } else {
      callback(null);
    }
  }, (error) => {
    console.error(`Error subscribing to game ${gameId}:`, error);
    if (onError) onError(error);
    else callback(null);
  });
};

// Your own hand. Only you can read it.
export const subscribeToHand = (
  gameId: string,
  playerId: string,
  callback: (cards: Card[] | null) => void,
  onError?: (error: Error) => void
): (() => void) => {
  return onSnapshot(doc(db, 'games', gameId, 'hands', playerId), (docSnapshot) => {
    callback(docSnapshot.exists() ? ((docSnapshot.data().cards as Card[] | undefined) ?? []) : null);
  }, (error) => {
    console.error(`Error subscribing to hand in game ${gameId}:`, error);
    if (onError) onError(error);
    else callback(null);
  });
};

export const getGame = async (gameId: string): Promise<Game | null> => {
  const gameSnap = await getDoc(doc(db, 'games', gameId));
  if (gameSnap.exists()) {
    return { id: gameSnap.id, ...gameSnap.data() } as Game;
  }
  return null;
};

export const getTeamPlayers = (game: Game, team: 0 | 1): string[] => {
  const teamPlayers: string[] = [];
  for (const playerId of game.players) {
    if (game.teams[playerId] === team) {
      teamPlayers.push(playerId);
    }
  }
  return teamPlayers;
};

export const getPlayerTeam = (game: Game, playerId: string): 0 | 1 | undefined => {
  return game.teams[playerId];
};

// Get all teammate player IDs for a given player (excluding the player themselves)
export const getTeammates = (game: Game, playerId: string): string[] => {
  const playerTeam = game.teams[playerId];
  if (playerTeam === undefined) return [];

  return game.players.filter(p => p !== playerId && game.teams[p] === playerTeam);
};

// Who a player with no cards can hand the turn to: a teammate with cards, or, once their
// whole team is out of cards, an opponent with cards (who then has to claim the rest).
export const getPassTurnTargets = (game: Game, playerId: string): string[] => {
  const teammates = getTeammates(game, playerId).filter(p => isPlayerAlive(game, p));
  if (teammates.length > 0) return teammates;
  return getOpponents(game, playerId).filter(p => isPlayerAlive(game, p));
};

export const belongsToHalfSuit = (hand: Card[], halfSuit: Card['halfSuit']): boolean => {
  return hand.some(card => card.halfSuit === halfSuit);
};

// Check if player has a specific card
export const hasCard = (hand: Card[], targetCard: Card): boolean => {
  return hand.some(card => card.suit === targetCard.suit && card.rank === targetCard.rank);
};

// Get all opponent player IDs for a given player
export const getOpponents = (game: Game, playerId: string): string[] => {
  const playerTeam = game.teams[playerId];
  if (playerTeam === undefined) return [];

  const opponents: string[] = [];
  for (const id of game.players) {
    if (id !== playerId && game.teams[id] !== playerTeam) {
      opponents.push(id);
    }
  }
  return opponents;
};

// Runs a callable and turns failures into { success: false, error } carrying the server's message.
const run = async <T extends GameActionResult>(label: string, action: () => Promise<T>): Promise<T | GameActionResult> => {
  try {
    return await action();
  } catch (error) {
    console.error(`Error in ${label}:`, error);
    const message = (error as { message?: string })?.message;
    return { success: false, error: message || 'An error occurred' };
  }
};

export const askForCard = (gameDocId: string, targetId: string, card: Card) =>
  run('askForCard', () => callAskForCard({ gameDocId, targetId, card }));

export const passTurnToTeammate = (gameDocId: string, teammateId: string) =>
  run('passTurnToTeammate', () => callPassTurnToTeammate({ gameDocId, teammateId }));

export const startDeclaration = (gameDocId: string) =>
  run('startDeclaration', () => callStartDeclaration({ gameDocId }));

export const abortDeclaration = (gameDocId: string) =>
  run('abortDeclaration', () => callAbortDeclaration({ gameDocId }));

export const selectDeclarationHalfSuit = (gameDocId: string, halfSuit: Card['halfSuit']) =>
  run('selectDeclarationHalfSuit', () => callSelectDeclarationHalfSuit({ gameDocId, halfSuit }));

export const selectDeclarationTeam = (gameDocId: string, team: 0 | 1) =>
  run('selectDeclarationTeam', () => callSelectDeclarationTeam({ gameDocId, team }));

export const finishDeclaration = (
  gameDocId: string,
  halfSuit: Card['halfSuit'],
  team: 0 | 1,
  assignments: { [cardKey: string]: string }
) => run('finishDeclaration', () => callFinishDeclaration({ gameDocId, halfSuit, team, assignments }));

export const voteForReplay = (gameDocId: string) =>
  run('voteForReplay', () => callVoteForReplay({ gameDocId }));

export const leaveGame = (gameDocId: string) =>
  run('leaveGame', () => callLeaveGame({ gameDocId }));

export const returnToGame = (gameDocId: string) =>
  run('returnToGame', () => callReturnToGame({ gameDocId }));

export const forfeitGame = (gameDocId: string) =>
  run('forfeitGame', () => callForfeitGame({ gameDocId }));

// Challenge functions
export const startChallenge = (gameDocId: string, halfSuit: Card['halfSuit']) =>
  run('startChallenge', () => callStartChallenge({ gameDocId, halfSuit }));

export const abortChallenge = (gameDocId: string) =>
  run('abortChallenge', () => callAbortChallenge({ gameDocId }));

export const respondToChallenge = (gameDocId: string, response: 'pass' | 'declare') =>
  run('respondToChallenge', () => callRespondToChallenge({ gameDocId, response }));

export const resolveChallengeTimeout = (gameDocId: string) =>
  run('resolveChallengeTimeout', () => callResolveChallengeTimeout({ gameDocId }));
