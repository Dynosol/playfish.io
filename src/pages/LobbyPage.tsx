import React, { useEffect, useState, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { Crown, AlertCircle, Check } from 'lucide-react';
import pencilIcon from '@/assets/pencil.png';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useAuth } from '../contexts/AuthContext';
import { useCurrentSession } from '../contexts/CurrentSessionContext';
import SEO from '@/components/SEO';
import { leaveLobby, deleteLobby, subscribeToLobby, joinLobby, startLobby, joinTeam, leaveTeam, swapPlayerTeam, areTeamsEven, randomizeTeams, updateLobbySettings, manageLobbyBot } from '../firebase/lobbyService';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import type { Lobby, LobbyBotChange } from '../firebase/lobbyService';
import { usePlayers } from '../hooks/usePlayers';
import { useRetry } from '../hooks/useRetry';
import { colors } from '../utils/colors';
import {
  logPageView, logLobbyLeft, logLobbyDeleted, logGameStarted,
  logTeamJoined, logTeamLeft, logTeamSwapped, logTeamsRandomized,
  logInviteLinkCopied, logLobbySettingChanged,
} from '../firebase/analytics';
import Header from '@/components/Header';
import ChatBox from '@/components/ChatBox';
import TeamPanel from '@/components/lobby/TeamPanel';
import LobbyControls from '@/components/lobby/LobbyControls';
import ConfirmationModal from '@/components/ui/ConfirmationModal';

// Same limit the server enforces (MAX_LOBBY_NAME_LENGTH in functions/src/handlers/lobby.ts)
const MAX_LOBBY_NAME_LENGTH = 30;

const LobbyPage: React.FC = () => {
  const { gameId } = useParams<{ gameId: string }>();
  const { user } = useAuth();
  const { currentLobby: userCurrentLobby, loading: sessionLoading } = useCurrentSession();
  const [lobby, setLobby] = useState<Lobby | null>(null);
  const [loading, setLoading] = useState(true);
  const [hasJoined, setHasJoined] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showLeaveConfirm, setShowLeaveConfirm] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [isEditingName, setIsEditingName] = useState(false);
  const [newLobbyName, setNewLobbyName] = useState('');
  const [savingName, setSavingName] = useState(false);
  const [pendingBotChange, setPendingBotChange] = useState<LobbyBotChange | null>(null);
  const [botError, setBotError] = useState('');
  // Team changes are shown the moment they're clicked, before the server confirms them, and rolled
  // back if it refuses. Each override is dropped once the lobby update reflects it (or, once
  // confirmed, at the next lobby update), so the screen can never drift from the real lobby.
  const [teamOverrides, setTeamOverrides] = useState<Record<string, { team: 0 | 1 | null; confirmed: boolean }>>({});
  const isLeavingRef = useRef(false);
  const autoJoinDecidedRef = useRef(false);
  const navigate = useNavigate();

  useEffect(() => { logPageView('Lobby', gameId); }, [gameId]);

  // Subscribe to the lobby being viewed (from URL param), once signed in: listeners opened
  // before sign-in are rejected by the security rules
  const uid = user?.uid;
  const { attempt: lobbyAttempt, retry: retryLobby } = useRetry();
  useEffect(() => {
    if (!gameId || !uid) return;

    // A read failure is retried rather than shown as "Lobby not found"
    const unsubscribe = subscribeToLobby(gameId, (lobbyData) => {
      setLobby(lobbyData);
      setLoading(false);
    }, retryLobby);

    return () => {
      isLeavingRef.current = false;
      unsubscribe();
    };
  }, [gameId, uid, lobbyAttempt, retryLobby]);

  // If user is viewing a different lobby than their current one, userCurrentLobby comes from context
  // (only show warnings if userCurrentLobby.id !== gameId)

  // Auto-redirect to home when lobby is deleted/gone
  useEffect(() => {
    if (!loading && !lobby && !isLeavingRef.current && hasJoined) {
      navigate('/');
    }
  }, [loading, lobby, hasJoined, navigate]);

  // Auto-redirect to game when lobby status changes to 'playing'
  useEffect(() => {
    if (!lobby || !gameId || !user) return;

    if (lobby.status === 'playing' && lobby.onGoingGame && lobby.players.includes(user.uid)) {
      navigate(`/game/${gameId}`);
    }
  }, [lobby?.status, lobby?.onGoingGame, lobby?.players, user, gameId, navigate]);

  useEffect(() => {
    // Wait until we know which lobby the user is already in before auto-joining this one
    if (!user || !lobby || !gameId || hasJoined || isLeavingRef.current || sessionLoading) return;

    if (lobby.players.includes(user.uid)) {
      setHasJoined(true);
      return;
    }

    // Auto-join is decided once, on arrival. Someone who came to watch (e.g. spectating a game
    // that later returns to the lobby) is never pulled in as a player.
    if (autoJoinDecidedRef.current) return;
    autoJoinDecidedRef.current = true;

    // Don't auto-join if user is already in a DIFFERENT lobby or game
    if (userCurrentLobby && userCurrentLobby.id !== gameId) {
      return;
    }

    if (lobby.status !== 'waiting' || lobby.players.length >= lobby.maxPlayers) {
      return;
    }

    const handleJoin = async () => {
      try {
        await joinLobby(gameId);
        setHasJoined(true);
      } catch (error) {
        console.error('Failed to join lobby:', error);
      }
    };

    handleJoin();
  }, [user, lobby, gameId, hasJoined, userCurrentLobby, sessionLoading]);

  const handleLeaveLobby = async () => {
    if (!user || !gameId) return;

    try {
      isLeavingRef.current = true;
      await leaveLobby(gameId);
      logLobbyLeft(gameId);
      navigate('/');
    } catch (error) {
      console.error('Failed to leave lobby:', error);
      isLeavingRef.current = false;
    }
  };

  const handleDeleteLobby = async () => {
    if (!user || !gameId) return;

    try {
      await deleteLobby(gameId);
      logLobbyDeleted(gameId);
      navigate('/');
    } catch (error) {
      console.error('Failed to delete lobby:', error);
    }
  };

  const handleStartLobby = async () => {
    if (!gameId || !lobby || lobby.createdBy !== user?.uid) return;

    try {
      await startLobby(gameId);
      logGameStarted({
        lobbyId: gameId,
        playerCount: lobby.players.length,
        challengeMode: lobby.challengeMode || false,
        bluffQuestions: lobby.bluffQuestions || false,
        declarationMode: lobby.declarationMode || 'own-turn',
        harshDeclarations: lobby.harshDeclarations !== false,
        highSuitsDouble: lobby.highSuitsDouble || false,
      });
    } catch (error) {
      console.error('Failed to start lobby:', error);
    }
  };

  // Drop overrides the lobby now reflects, and confirmed ones once a newer lobby update arrives
  useEffect(() => {
    if (!lobby) return;
    setTeamOverrides(current => {
      const entries = Object.entries(current);
      const kept = entries.filter(([playerId, override]) => !override.confirmed && lobby.teams[playerId] !== override.team);
      return kept.length === entries.length ? current : Object.fromEntries(kept);
    });
  }, [lobby]);

  // The lobby as shown: the real lobby with any pending team changes on top
  const shownLobby: Lobby | null = lobby && Object.keys(teamOverrides).length > 0
    ? {
        ...lobby,
        teams: {
          ...lobby.teams,
          ...Object.fromEntries(Object.entries(teamOverrides)
            .filter(([playerId]) => lobby.players.includes(playerId))
            .map(([playerId, override]) => [playerId, override.team]))
        }
      }
    : lobby;

  // Shows a team change immediately, then confirms it with the server (or rolls it back)
  const applyTeamChange = async (playerId: string, team: 0 | 1 | null, request: () => Promise<void>) => {
    setTeamOverrides(current => ({ ...current, [playerId]: { team, confirmed: false } }));
    try {
      await request();
      setTeamOverrides(current => (current[playerId]?.team === team
        ? { ...current, [playerId]: { team, confirmed: true } }
        : current));
    } catch (error) {
      setTeamOverrides(current => {
        const next = { ...current };
        if (next[playerId]?.team === team) delete next[playerId];
        return next;
      });
      throw error;
    }
  };

  const handleJoinTeam = async (team: 0 | 1) => {
    if (!gameId || !user) return;

    try {
      await applyTeamChange(user.uid, team, () => joinTeam(gameId, team));
      logTeamJoined({ lobbyId: gameId, team });
    } catch (error) {
      console.error('Failed to join team:', error);
    }
  };

  const handleLeaveTeam = async () => {
    if (!gameId || !user) return;

    try {
      await applyTeamChange(user.uid, null, () => leaveTeam(gameId));
      logTeamLeft(gameId);
    } catch (error) {
      console.error('Failed to leave team:', error);
    }
  };

  const handleSwapTeam = async (playerId: string) => {
    if (!gameId || !shownLobby || shownLobby.createdBy !== user?.uid) return;

    const currentTeam = shownLobby.teams[playerId];
    if (currentTeam !== 0 && currentTeam !== 1) return;
    try {
      await applyTeamChange(playerId, currentTeam === 0 ? 1 : 0, () => swapPlayerTeam(gameId, playerId));
      logTeamSwapped(gameId);
    } catch (error) {
      console.error('Failed to swap team:', error);
    }
  };

  const handleRandomizeTeams = async () => {
    if (!gameId || !lobby || lobby.createdBy !== user?.uid) return;

    try {
      await randomizeTeams(gameId);
      logTeamsRandomized(gameId);
    } catch (error) {
      console.error('Failed to randomize teams:', error);
    }
  };

  const handleBotChange = async (change: LobbyBotChange) => {
    if (!lobby || lobby.status !== 'waiting' || lobby.createdBy !== user?.uid || pendingBotChange) return;
    setBotError('');
    setPendingBotChange(change);
    try {
      await manageLobbyBot(lobby, change);
    } catch (error) {
      setBotError(error instanceof Error ? error.message : 'Could not update the bot. Please try again.');
    } finally {
      setPendingBotChange(null);
    }
  };

  // The host renames the lobby the same way users rename themselves: click the name or the pencil
  const startEditingLobbyName = () => {
    setNewLobbyName(lobby?.name ?? '');
    setIsEditingName(true);
  };

  const handleSaveLobbyName = async () => {
    if (!gameId || !lobby || lobby.createdBy !== user?.uid) return;
    const name = newLobbyName.trim();
    if (name.length === 0 || name.length > MAX_LOBBY_NAME_LENGTH) return;
    if (name === lobby.name) {
      setIsEditingName(false);
      return;
    }
    setSavingName(true);
    try {
      await updateLobbySettings(gameId, { name });
      setIsEditingName(false);
    } catch (error) {
      console.error('Failed to rename lobby:', error);
    } finally {
      setSavingName(false);
    }
  };

  const handleToggleChallengeMode = async () => {
    if (!gameId || !lobby || lobby.createdBy !== user?.uid) return;

    try {
      await updateLobbySettings(gameId, { challengeMode: !lobby.challengeMode });
      logLobbySettingChanged({ setting: 'challenge_mode', value: !lobby.challengeMode });
    } catch (error) {
      console.error('Failed to toggle challenge mode:', error);
    }
  };

  const handleToggleBluffQuestions = async () => {
    if (!gameId || !lobby || lobby.createdBy !== user?.uid) return;

    try {
      await updateLobbySettings(gameId, { bluffQuestions: !lobby.bluffQuestions });
      logLobbySettingChanged({ setting: 'bluff_questions', value: !lobby.bluffQuestions });
    } catch (error) {
      console.error('Failed to toggle bluff questions:', error);
    }
  };

  const handleSetDeclarationMode = async (mode: 'own-turn' | 'team-turn' | 'anytime') => {
    if (!gameId || !lobby || lobby.createdBy !== user?.uid) return;

    try {
      await updateLobbySettings(gameId, { declarationMode: mode });
      logLobbySettingChanged({ setting: 'declaration_mode', value: mode });
    } catch (error) {
      console.error('Failed to set declaration mode:', error);
    }
  };

  const handleToggleHarshDeclarations = async () => {
    if (!gameId || !lobby || lobby.createdBy !== user?.uid) return;

    try {
      await updateLobbySettings(gameId, { harshDeclarations: !(lobby.harshDeclarations !== false) });
      logLobbySettingChanged({ setting: 'harsh_declarations', value: !(lobby.harshDeclarations !== false) });
    } catch (error) {
      console.error('Failed to toggle harsh declarations:', error);
    }
  };

  const handleToggleHighSuitsDouble = async () => {
    if (!gameId || !lobby || lobby.createdBy !== user?.uid) return;

    try {
      await updateLobbySettings(gameId, { highSuitsDouble: !lobby.highSuitsDouble });
      logLobbySettingChanged({ setting: 'high_suits_double', value: !lobby.highSuitsDouble });
    } catch (error) {
      console.error('Failed to toggle high suits double:', error);
    }
  };

  const handleCopyInviteLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      logInviteLinkCopied(gameId || '');
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (error) {
      console.error('Failed to copy:', error);
    }
  };

  const getTeamPlayers = (team: 0 | 1 | null): string[] => {
    const lobby = shownLobby;
    if (!lobby) return [];
    return lobby.players.filter(playerId => lobby.teams[playerId] === team);
  };

  const getUnassignedPlayers = (): string[] => {
    const lobby = shownLobby;
    if (!lobby) return [];
    return lobby.players.filter(playerId => lobby.teams[playerId] === null);
  };

  const { getUsername, getUserColor } = usePlayers(lobby?.players ?? [], lobby?.bots);

  if (loading) {
    return (
      <div className="min-h-screen bg-white flex items-center justify-center">
        <div className="text-sm text-gray-500">Loading lobby...</div>
      </div>
    );
  }

  if (!lobby) {
    return (
      <div className="min-h-screen bg-white flex flex-col">
        <Header type="home" />
        <main className="flex-1 flex items-center justify-center px-4">
          <div className="bg-white border border-gray-200 p-6 max-w-md w-full text-center">
            <h1 className="text-base font-semibold mb-1">Lobby not found</h1>
            <p className="text-sm text-gray-500 mb-4">This lobby may have been deleted or doesn't exist.</p>
            <button
              onClick={() => navigate('/')}
              className="w-full py-2 px-4 text-sm bg-black text-white font-medium hover:opacity-90 transition-opacity"
            >
              Back to Home
            </button>
          </div>
        </main>
      </div>
    );
  }

  const unassignedPlayers = getUnassignedPlayers();
  const teamsEven = areTeamsEven(shownLobby ?? lobby);
  const isHost = lobby.createdBy === user?.uid;
  const userTeam = user ? (shownLobby ?? lobby).teams[user.uid] : null;
  // Only show "in active game elsewhere" if user's current lobby is playing AND it's a different lobby
  const isInActiveGameElsewhere = userCurrentLobby?.status === 'playing' && userCurrentLobby?.id !== gameId;
  const isInThisLobby = user && lobby.players.includes(user.uid);
  const historicalScores = lobby.historicalScores || { 0: 0, 1: 0 };

  return (
    <div className="h-screen bg-white flex flex-col overflow-hidden">
      <SEO
        title={`Lobby: ${lobby?.name || 'Loading...'}`}
        description="Fish card game lobby - waiting for players."
        noindex={true}
      />
      <Header type="home" />

      <div className="flex-1 flex flex-col lg:flex-row overflow-hidden">
        {/* Left Sidebar - Chat (hidden on mobile) */}
        <div className="hidden lg:block p-3 shrink-0">
          {gameId && user ? (
            <ChatBox chatId={gameId} className="border border-gray-200" title="Lobby Chat" since={lobby.createdAt} />
          ) : (
            <div className="w-72" />
          )}
        </div>

        <main className="flex-1 overflow-y-auto p-2 sm:p-3">
          <div className="container mx-auto">
            {/* Warning if in another active game */}
            {isInActiveGameElsewhere && !isInThisLobby && (
              <div className="mb-3 border p-2" style={{ borderColor: colors.red }}>
                <div className="flex items-center gap-2">
                  <AlertCircle className="h-4 w-4" style={{ color: colors.red }} />
                  <div className="flex-1">
                    <p className="text-sm font-medium" style={{ color: colors.red }}>You're in an active game</p>
                    <p className="text-xs text-gray-500">Finish your current game before joining this lobby.</p>
                  </div>
                  <button
                    onClick={() => navigate(`/game/${userCurrentLobby?.id}`)}
                    className="px-3 py-1.5 text-sm text-white font-medium transition-colors hover:opacity-90"
                    style={{ backgroundColor: colors.red }}
                  >
                    Return to Game
                  </button>
                </div>
              </div>
            )}

            <div className="space-y-2 sm:space-y-3">
              {/* Teams and Options */}
              <div className="space-y-2 sm:space-y-3">
                {/* Lobby Header - Centered */}
                <div className="text-center pb-2 sm:pb-3 border-b border-gray-200 bg-white p-3 sm:p-4 rounded shadow">
                  <h1 className="text-xl sm:text-2xl">
                    <span className="font-normal">Lobby name: </span>
                    {isHost && isEditingName ? (
                      <span className="inline-flex items-center gap-1 align-middle">
                        <TooltipProvider>
                          <Tooltip open={newLobbyName.trim().length > MAX_LOBBY_NAME_LENGTH}>
                            <TooltipTrigger asChild>
                              <input
                                value={newLobbyName}
                                onChange={(e) => setNewLobbyName(e.target.value)}
                                className={cn(
                                  "border-b bg-transparent outline-none font-semibold w-48 text-center",
                                  newLobbyName.trim().length > MAX_LOBBY_NAME_LENGTH ? "border-red-500" : "border-gray-400"
                                )}
                                maxLength={MAX_LOBBY_NAME_LENGTH + 5}
                                autoFocus
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' && newLobbyName.trim().length <= MAX_LOBBY_NAME_LENGTH) handleSaveLobbyName();
                                  if (e.key === 'Escape') setIsEditingName(false);
                                }}
                                disabled={savingName}
                              />
                            </TooltipTrigger>
                            <TooltipContent side="bottom" className="bg-red-500 text-white">
                              <p>Choose a shorter name!</p>
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-8 w-8 text-muted-foreground hover:text-foreground"
                          onClick={handleSaveLobbyName}
                          disabled={savingName || newLobbyName.trim().length === 0 || newLobbyName.trim().length > MAX_LOBBY_NAME_LENGTH}
                        >
                          <Check className="h-4 w-4" />
                        </Button>
                      </span>
                    ) : isHost ? (
                      <>
                        <span
                          role="button"
                          tabIndex={0}
                          className="font-semibold cursor-pointer"
                          onClick={startEditingLobbyName}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              startEditingLobbyName();
                            }
                          }}
                        >
                          {lobby.name}
                        </span>
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-8 w-8 ml-1 align-middle text-muted-foreground hover:text-foreground"
                          onClick={startEditingLobbyName}
                        >
                          <img src={pencilIcon} alt="Edit" className="h-4 w-4" />
                        </Button>
                      </>
                    ) : (
                      <span className="font-semibold">{lobby.name}</span>
                    )}
                  </h1>
                  {(historicalScores[0] > 0 || historicalScores[1] > 0) && (
                    <div className="mt-2 inline-block bg-white px-4 py-2 rounded shadow-sm text-2xl font-bold">
                      Score: <span style={{ color: colors.red }}>{historicalScores[0]}</span>
                      <span className="mx-1">-</span>
                      <span style={{ color: colors.blue }}>{historicalScores[1]}</span>
                    </div>
                  )}
                </div>

                {/* Teams */}
                {lobby.status === 'waiting' && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2 sm:gap-3">
                    {([0, 1] as const).map(team => (
                      <TeamPanel
                        key={team}
                        team={team}
                        teamPlayers={getTeamPlayers(team)}
                        lobby={shownLobby ?? lobby}
                        userId={user?.uid}
                        userTeam={userTeam}
                        isHost={isHost}
                        isInThisLobby={!!isInThisLobby}
                        onJoinTeam={handleJoinTeam}
                        onSwapTeam={handleSwapTeam}
                        onBotChange={handleBotChange}
                        pendingBotChange={pendingBotChange}
                        getUsername={getUsername}
                        getUserColor={getUserColor}
                      />
                    ))}
                  </div>
                )}

                {botError && isHost && lobby.status === 'waiting' && (
                  <p role="alert" className="text-center text-sm text-destructive">{botError}</p>
                )}

                {/* Unassigned Players */}
                {lobby.status === 'waiting' && (
                  <div className="p-2 border border-gray-200">
                    <h3 className="text-xs text-gray-500 mb-1.5">Unassigned Players</h3>
                    <div className="flex items-center justify-between gap-4">
                      <div className="flex flex-wrap gap-2 flex-1">
                        {unassignedPlayers.length > 0 ? (
                          unassignedPlayers.map(playerId => {
                            const isCurrentUser = playerId === user?.uid;
                            const isPlayerHost = playerId === lobby.createdBy;

                            return (
                              <div
                                key={playerId}
                                className="flex items-center gap-1 px-3 py-1 rounded-full"
                                style={{
                                  border: `1px solid ${colors.grayMedium}`,
                                  backgroundColor: 'transparent',
                                  boxShadow: '0 1px 2px rgba(0, 0, 0, 0.05)'
                                }}
                              >
                                <span className={`text-sm font-semibold ${isCurrentUser ? 'italic' : ''}`} style={{ color: getUserColor(playerId) }}>
                                  {isCurrentUser ? 'You' : getUsername(playerId)}
                                </span>
                                {isPlayerHost && <Crown className="h-3 w-3 text-yellow-400" />}
                              </div>
                            );
                          })
                        ) : (
                          <span className="text-sm text-gray-400 italic">None</span>
                        )}
                      </div>
                      {isInThisLobby && userTeam !== null && (
                        <button
                          onClick={handleLeaveTeam}
                          disabled={!!pendingBotChange}
                          className="px-4 py-2 text-sm text-white font-medium transition-colors rounded hover:opacity-90 disabled:opacity-60"
                          style={{ backgroundColor: colors.grayMedium }}
                        >
                          Leave Team
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {/* Game in progress */}
                {lobby.status === 'playing' && lobby.onGoingGame && (
                  <div className="p-6 text-center border border-gray-200">
                    <h2 className="text-base font-semibold mb-1">Game in Progress</h2>
                    <p className="text-sm text-gray-500">This lobby has an active game.</p>
                  </div>
                )}

                {/* Options */}
                <div className="bg-white p-2 sm:p-3 rounded shadow space-y-2 max-w-2xl mx-auto">
                  {/* Status Info */}
                  <div className="flex items-center justify-between">
                    <span className="text-sm text-gray-500">{lobby.players.length}/{lobby.maxPlayers} players</span>
                    {(lobby.stale || lobby.status === 'playing' || (lobby.status === 'waiting' && (lobby.players.length < lobby.maxPlayers || !teamsEven))) && (
                      <div
                        className="px-3 py-1 text-xs font-normal rounded-full text-white"
                        style={{
                          backgroundColor: lobby.stale && lobby.status === 'waiting'
                            ? colors.grayMedium
                            : lobby.status === 'waiting'
                              ? colors.purple
                              : '#f59e0b'
                        }}
                      >
                        {lobby.stale && lobby.status === 'waiting'
                          ? 'Stale'
                          : lobby.status === 'waiting'
                            ? (lobby.players.length < lobby.maxPlayers
                                ? 'Waiting for players'
                                : !teamsEven
                                  ? 'Teams must be balanced to start'
                                  : 'Ready to start')
                            : 'In Progress'}
                      </div>
                    )}
                  </div>

                  {/* Game Options - visible to all, editable by host only */}
                  {lobby.status === 'waiting' && (
                    <div className="space-y-0">
                      {/* Challenge Mode Toggle */}
                      <div className="flex items-center justify-between py-1 border-t border-gray-100">
                        <TooltipProvider>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className="text-sm font-medium cursor-help">
                                Challenge Mode
                              </span>
                            </TooltipTrigger>
                            <TooltipContent side="bottom" className="max-w-xs">
                              <p>Players can challenge opponents to declare a half-suit before they act on their turn</p>
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={lobby.challengeMode || false}
                          onClick={handleToggleChallengeMode}
                          disabled={!isHost}
                          className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${!isHost ? 'opacity-60 cursor-not-allowed' : ''}`}
                          style={{ backgroundColor: lobby.challengeMode ? colors.amber : '#d1d5db' }}
                        >
                          <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                            lobby.challengeMode ? 'translate-x-4' : 'translate-x-0.5'
                          }`} />
                        </button>
                      </div>

                      {/* Bluff Questions Toggle */}
                      <div className="flex items-center justify-between py-1 border-t border-gray-100">
                        <TooltipProvider>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className="text-sm font-medium cursor-help">
                                Bluff Questions
                              </span>
                            </TooltipTrigger>
                            <TooltipContent side="bottom" className="max-w-xs">
                              <p>Players can ask for cards they already hold (still need a card in that half-suit)</p>
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={lobby.bluffQuestions || false}
                          onClick={handleToggleBluffQuestions}
                          disabled={!isHost}
                          className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${!isHost ? 'opacity-60 cursor-not-allowed' : ''}`}
                          style={{ backgroundColor: lobby.bluffQuestions ? colors.amber : '#d1d5db' }}
                        >
                          <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                            lobby.bluffQuestions ? 'translate-x-4' : 'translate-x-0.5'
                          }`} />
                        </button>
                      </div>

                      {/* Declaration Mode Selector */}
                      <div className="flex items-center justify-between py-1 border-t border-gray-100">
                        <TooltipProvider>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className="text-sm font-medium cursor-help">
                                Declaration Mode
                              </span>
                            </TooltipTrigger>
                            <TooltipContent side="bottom" className="max-w-xs">
                              <p>Controls when players can declare half-suits</p>
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                        <div className={`flex rounded overflow-hidden border ${!isHost ? 'opacity-60' : ''}`} style={{ borderColor: colors.grayLight }}>
                          {(['own-turn', 'team-turn', 'anytime'] as const).map((mode) => (
                            <button
                              key={mode}
                              type="button"
                              onClick={() => handleSetDeclarationMode(mode)}
                              disabled={!isHost}
                              className={`px-2 py-0.5 text-xs transition-colors ${!isHost ? 'cursor-not-allowed' : ''}`}
                              style={{
                                backgroundColor: (lobby.declarationMode || 'own-turn') === mode ? colors.amber : 'white',
                                color: (lobby.declarationMode || 'own-turn') === mode ? 'white' : '#374151'
                              }}
                            >
                              {mode === 'own-turn' ? 'Own' : mode === 'team-turn' ? 'Team' : 'Any'}
                            </button>
                          ))}
                        </div>
                      </div>

                      {/* Harsh Declarations Toggle */}
                      <div className="flex items-center justify-between py-1 border-t border-gray-100">
                        <TooltipProvider>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className="text-sm font-medium cursor-help">
                                Harsh Declarations
                              </span>
                            </TooltipTrigger>
                            <TooltipContent side="bottom" className="max-w-xs">
                              <p>Wrong card distribution gives the half-suit to opponents (default: on)</p>
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={lobby.harshDeclarations !== false}
                          onClick={handleToggleHarshDeclarations}
                          disabled={!isHost}
                          className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${!isHost ? 'opacity-60 cursor-not-allowed' : ''}`}
                          style={{ backgroundColor: lobby.harshDeclarations !== false ? colors.amber : '#d1d5db' }}
                        >
                          <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                            lobby.harshDeclarations !== false ? 'translate-x-4' : 'translate-x-0.5'
                          }`} />
                        </button>
                      </div>

                      {/* High Suits Double Toggle */}
                      <div className="flex items-center justify-between py-1 border-t border-b border-gray-100">
                        <TooltipProvider>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className="text-sm font-medium cursor-help">
                                High Suits Double
                              </span>
                            </TooltipTrigger>
                            <TooltipContent side="bottom" className="max-w-xs">
                              <p>High half-suits (9-A) score 2 points. Win threshold becomes 7 instead of 5.</p>
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={lobby.highSuitsDouble || false}
                          onClick={handleToggleHighSuitsDouble}
                          disabled={!isHost}
                          className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${!isHost ? 'opacity-60 cursor-not-allowed' : ''}`}
                          style={{ backgroundColor: lobby.highSuitsDouble ? colors.amber : '#d1d5db' }}
                        >
                          <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                            lobby.highSuitsDouble ? 'translate-x-4' : 'translate-x-0.5'
                          }`} />
                        </button>
                      </div>
                    </div>
                  )}

                  <LobbyControls
                    isHost={isHost}
                    isInThisLobby={!!isInThisLobby}
                    isWaiting={lobby.status === 'waiting'}
                    isPlaying={lobby.status === 'playing'}
                    teamsEven={teamsEven}
                    updatingBots={!!pendingBotChange}
                    playerCount={lobby.players.length}
                    copied={copied}
                    gameId={gameId || ''}
                    onStartLobby={handleStartLobby}
                    onCopyInviteLink={handleCopyInviteLink}
                    onRandomizeTeams={handleRandomizeTeams}
                    onLeave={() => setShowLeaveConfirm(true)}
                    onDelete={() => setShowDeleteConfirm(true)}
                    onNavigateToGame={() => navigate(`/game/${gameId}`)}
                    onSpectateGame={() => navigate(`/game/${gameId}`)}
                  />

                  {!isInThisLobby && lobby.status === 'waiting' && (
                    <p className="text-xs text-gray-500 text-center">
                      {userCurrentLobby && userCurrentLobby.id !== gameId
                        ? (userCurrentLobby.status === 'playing'
                            ? 'You must leave your current game before joining another'
                            : 'You must leave your current lobby before joining another')
                        : 'You are spectating this lobby'}
                    </p>
                  )}
                </div>
              </div>
            </div>

            {/* Mobile Chat - shown at bottom on mobile, inside main content area for consistent spacing */}
            {gameId && user && (
              <div className="lg:hidden mt-2 sm:mt-3">
                <ChatBox chatId={gameId} className="border border-gray-200 rounded-lg h-48" title="Lobby Chat" since={lobby.createdAt} />
              </div>
            )}
          </div>
        </main>
      </div>

      {/* Leave Confirmation Modal */}
      <ConfirmationModal
        isOpen={showLeaveConfirm}
        title="Leave Lobby?"
        message="Are you sure you want to leave this lobby?"
        confirmLabel="Leave"
        onConfirm={() => {
          setShowLeaveConfirm(false);
          handleLeaveLobby();
        }}
        onCancel={() => setShowLeaveConfirm(false)}
      />

      {/* Delete Confirmation Modal */}
      <ConfirmationModal
        isOpen={showDeleteConfirm}
        title="Delete Lobby?"
        message="This will permanently delete the lobby and remove all players. This action cannot be undone."
        confirmLabel="Delete"
        onConfirm={() => {
          setShowDeleteConfirm(false);
          handleDeleteLobby();
        }}
        onCancel={() => setShowDeleteConfirm(false)}
      />
    </div>
  );
};

export default LobbyPage;
