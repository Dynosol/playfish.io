import React, { createContext, useContext, useEffect, useState } from 'react';
import { useUserDocument } from './UserDocumentContext';
import { useAuth } from './AuthContext';
import { subscribeToLobby } from '../firebase/lobbyService';
import { subscribeToGame } from '../firebase/gameService';
import type { Lobby } from '../firebase/lobbyService';
import type { Game } from '../firebase/gameService';

interface CurrentSessionContextType {
  currentLobby: Lobby | null;
  currentGame: Game | null;
  loading: boolean;
}

const CurrentSessionContext = createContext<CurrentSessionContextType>({
  currentLobby: null,
  currentGame: null,
  loading: true,
});

// eslint-disable-next-line react-refresh/only-export-components
export const useCurrentSession = () => useContext(CurrentSessionContext);

export const CurrentSessionProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user } = useAuth();
  const { userDoc, loading: userDocLoading } = useUserDocument();
  const uid = user?.uid;
  // Results are stored with the id they belong to, so "still loading" is derived during render:
  // there's never a render where the user doc has loaded but their lobby looks empty (which
  // could make a lobby page auto-join someone who's already in another lobby).
  const currentLobbyId = userDoc?.currentLobbyId ?? null;
  const [lobbyState, setLobbyState] = useState<{ id: string; lobby: Lobby | null } | null>(null);
  useEffect(() => {
    if (!currentLobbyId || !uid) return;
    return subscribeToLobby(currentLobbyId, (lobby) => {
      // Ignore a stale pointer to a lobby the user is no longer part of
      setLobbyState({ id: currentLobbyId, lobby: lobby && lobby.players.includes(uid) ? lobby : null });
    });
  }, [currentLobbyId, uid]);
  const currentLobby = currentLobbyId && lobbyState?.id === currentLobbyId ? lobbyState.lobby : null;
  const lobbyLoading = !!currentLobbyId && lobbyState?.id !== currentLobbyId;

  const currentGameId = currentLobby?.onGoingGame ?? null;
  const [gameState, setGameState] = useState<{ id: string; game: Game | null } | null>(null);
  useEffect(() => {
    if (!currentGameId) return;
    return subscribeToGame(currentGameId, (game) => setGameState({ id: currentGameId, game }));
  }, [currentGameId]);
  const currentGame = currentGameId && gameState?.id === currentGameId ? gameState.game : null;
  const gameLoading = !!currentGameId && gameState?.id !== currentGameId;

  const loading = userDocLoading || lobbyLoading || gameLoading;

  return (
    <CurrentSessionContext.Provider value={{ currentLobby, currentGame, loading }}>
      {children}
    </CurrentSessionContext.Provider>
  );
};
