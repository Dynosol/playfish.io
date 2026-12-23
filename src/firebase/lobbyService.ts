import {
  collection,
  query,
  where,
  onSnapshot,
  doc,
  type DocumentData,
  Timestamp
} from 'firebase/firestore';
import type { BotLevel, BotRoster } from '@/types/bots';
import { db } from './config';
import {
  callCreateLobby,
  callJoinLobby,
  callLeaveLobby,
  callDeleteLobby,
  callJoinTeam,
  callLeaveTeam,
  callSwapPlayerTeam,
  callRandomizeTeams,
  callManageLobbyBot,
  callUpdateLobbySettings,
  callStartLobby,
  callReturnToLobby
} from './functionsClient';

// Helper to convert Firestore Timestamp to Date
const toDate = (timestamp: Timestamp | Date | undefined): Date => {
  if (!timestamp) return new Date();
  if (timestamp instanceof Timestamp) return timestamp.toDate();
  return timestamp;
};

export interface Lobby {
  id: string;
  uuid: string; // Permanent unique identifier (persists in historical collections)
  name: string;
  players: string[];
  bots?: BotRoster;
  teams: { [playerId: string]: 0 | 1 | null };
  maxPlayers: number;
  status: 'waiting' | 'playing' | 'finished';
  createdBy: string;
  createdAt: Date;
  onGoingGame: string | null;
  historicalScores: { 0: number; 1: number };
  lastActivityAt?: number; // timestamp of last action (for inactivity detection)
  stale?: boolean; // whether the lobby is stale due to inactivity
  isPrivate?: boolean; // private lobbies don't appear in public list but can be joined via direct link
  challengeMode?: boolean; // whether challenges are enabled for games in this lobby
  bluffQuestions?: boolean; // allow asking for cards you already hold
  declarationMode?: 'own-turn' | 'team-turn' | 'anytime'; // who can declare when
  harshDeclarations?: boolean; // wrong distribution = opponent scores (default true)
  highSuitsDouble?: boolean; // high half-suits worth 2 points
}

export interface CreateLobbyData {
  name: string;
  maxPlayers: number;
  isPrivate?: boolean;
  challengeMode?: boolean;
  bluffQuestions?: boolean;
  declarationMode?: 'own-turn' | 'team-turn' | 'anytime';
  harshDeclarations?: boolean;
  highSuitsDouble?: boolean;
}

const parseLobby = (id: string, data: DocumentData): Lobby => ({
  ...data,
  id,
  bots: data.bots ?? {},
  createdAt: toDate(data.createdAt)
} as Lobby);

export const subscribeToActiveLobbies = (
  callback: (lobbies: Lobby[]) => void
): (() => void) => {
  const lobbiesQuery = query(
    collection(db, 'lobbies'),
    where('status', 'in', ['waiting', 'playing'])
  );

  return onSnapshot(
    lobbiesQuery,
    (snapshot) => {
      const lobbiesList = snapshot.docs
        .map(docSnap => parseLobby(docSnap.id, docSnap.data()))
        .filter(lobby => !lobby.isPrivate); // Filter out private lobbies
      callback(lobbiesList);
    },
    (error) => {
      console.error('Error subscribing to lobbies:', error);
      // Still call callback with empty array so loading state clears
      callback([]);
    }
  );
};

// `callback(null)` means the lobby doesn't exist. Listener failures go to `onError` when given
// (otherwise they're reported as a missing lobby).
export const subscribeToLobby = (
  lobbyId: string,
  callback: (lobby: Lobby | null) => void,
  onError?: (error: Error) => void
): (() => void) => {
  return onSnapshot(doc(db, 'lobbies', lobbyId), (docSnapshot) => {
    if (docSnapshot.exists()) {
      callback(parseLobby(docSnapshot.id, docSnapshot.data()));
    } else {
      callback(null);
    }
  }, (error) => {
    console.error(`Error subscribing to lobby ${lobbyId}:`, error);
    if (onError) onError(error);
    else callback(null);
  });
};

// Helper function kept for areTeamsEven which is used by LobbyPage
// All write operations are now handled by Cloud Functions

export const createLobby = async (lobbyData: CreateLobbyData): Promise<string> => {
  const result = await callCreateLobby({
    name: lobbyData.name,
    maxPlayers: lobbyData.maxPlayers,
    isPrivate: lobbyData.isPrivate,
    challengeMode: lobbyData.challengeMode,
    bluffQuestions: lobbyData.bluffQuestions,
    declarationMode: lobbyData.declarationMode,
    harshDeclarations: lobbyData.harshDeclarations,
    highSuitsDouble: lobbyData.highSuitsDouble
  });
  return result.lobbyId;
};

export const joinLobby = async (lobbyId: string): Promise<void> => {
  await callJoinLobby({ lobbyId });
};

export const leaveLobby = async (lobbyId: string): Promise<void> => {
  await callLeaveLobby({ lobbyId });
};

export const deleteLobby = async (lobbyId: string): Promise<void> => {
  await callDeleteLobby({ lobbyId });
};

export const joinTeam = async (lobbyId: string, team: 0 | 1): Promise<void> => {
  await callJoinTeam({ lobbyId, team });
};

export const leaveTeam = async (lobbyId: string): Promise<void> => {
  await callLeaveTeam({ lobbyId });
};

export const swapPlayerTeam = async (lobbyId: string, playerId: string): Promise<void> => {
  await callSwapPlayerTeam({ lobbyId, playerId });
};

export type LobbyBotChange =
  | { action: 'add'; team: 0 | 1; slot: number }
  | { action: 'remove'; botId: string }
  | { action: 'level'; botId: string; level: BotLevel };

export const manageLobbyBot = async (lobby: Lobby, change: LobbyBotChange): Promise<void> => {
  await callManageLobbyBot({
    lobbyId: lobby.id,
    lobbyUuid: lobby.uuid || lobby.id,
    ...change,
    ...(change.action === 'add' && { level: 'medium' as const })
  });
};

export const areTeamsEven = (lobby: Lobby): boolean => {
  let team0Count = 0;
  let team1Count = 0;

  for (const playerId of lobby.players) {
    const team = lobby.teams[playerId];
    // Use == to handle potential type coercion from Firestore
    if (team == 0) {
      team0Count++;
    } else if (team == 1) {
      team1Count++;
    }
  }

  // Check: equal teams, at least one per team, and no unassigned players
  const totalAssigned = team0Count + team1Count;
  return team0Count === team1Count && team0Count > 0 && totalAssigned === lobby.players.length;
};

export const randomizeTeams = async (lobbyId: string): Promise<void> => {
  await callRandomizeTeams({ lobbyId });
};

export const updateLobbySettings = async (
  lobbyId: string,
  settings: {
    name?: string;
    challengeMode?: boolean;
    bluffQuestions?: boolean;
    declarationMode?: 'own-turn' | 'team-turn' | 'anytime';
    harshDeclarations?: boolean;
    highSuitsDouble?: boolean;
  }
): Promise<void> => {
  await callUpdateLobbySettings({ lobbyId, ...settings });
};

export const startLobby = async (lobbyId: string): Promise<void> => {
  await callStartLobby({ lobbyId });
};

// gameDocId: the game the caller is looking at; ignored by the server if the lobby has moved on
export const returnToLobby = async (lobbyId: string, gameDocId?: string): Promise<void> => {
  await callReturnToLobby({ lobbyId, ...(gameDocId && { gameDocId }) });
};

// The host can start a rematch from the game-over screen; ignored if the lobby has moved on from that game
export const replayGame = async (lobbyId: string, fromGameId: string): Promise<void> => {
  await callStartLobby({ lobbyId, fromGameId });
};

