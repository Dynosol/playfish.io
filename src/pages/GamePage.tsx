import React, { useEffect, useState, useMemo, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import Header from '@/components/Header';
import SEO from '@/components/SEO';
import {
  subscribeToGame,
  subscribeToHand,
  getOpponents,
  getTeammates,
  getPlayerTeam,
  getHandCounts,
  askForCard,
  passTurnToTeammate,
  belongsToHalfSuit,
  getHalfSuitFromCard,
  getCardKey,
  isPlayerAlive,
  startDeclaration,
  abortDeclaration,
  selectDeclarationHalfSuit,
  selectDeclarationTeam,
  finishDeclaration,
  voteForReplay,
  leaveGame,
  forfeitGame,
  startChallenge,
  respondToChallenge,
  resolveChallengeTimeout,
  LEAVE_TIMEOUT_SECONDS,
  CHALLENGE_TIMEOUT_SECONDS,
  type Card
} from '../firebase/gameService';
import { subscribeToLobby, returnToLobby, replayGame } from '../firebase/lobbyService';
import {
  logPageView, logCardAsked, logTurnPassed, logDeclarationStarted,
  logDeclarationCompleted, logDeclarationAborted, logChallengeStarted,
  logChallengeResponded, logGameOver, logReplayVoted, logGameLeft,
  logGameForfeited, logReturnToLobby, logReplayStarted,
  logHandShuffled, logHandSorted,
} from '../firebase/analytics';
import type { Game } from '../firebase/gameService';
import type { Lobby } from '../firebase/lobbyService';
import ChatBox from '../components/ChatBox';
import { useUsers } from '../hooks/useUsername';
import { getUserColorHex } from '../utils/userColors';
import { useBreakpoint } from '../hooks/useBreakpoint';
import { sortCards, getNextSortMethod, getSortMethodLabel, type SortMethod } from '../utils/cardSorting';
import { useCardDrag, type CardDimensions } from '../hooks/useCardDrag';
import { useRetry } from '../hooks/useRetry';
import MobileOpponentGrid from '../components/game/MobileOpponentGrid';
import GameInfoSheet from '../components/game/GameInfoSheet';
import DeclarationOverlay from '../components/game/DeclarationOverlay';
import GameOverCard from '../components/game/GameOverCard';
import GameSidebar from '../components/game/GameSidebar';
import PlayerHand, { MobilePlayerHand } from '../components/game/PlayerHand';
import AskCardDialog from '../components/game/AskCardDialog';
import SelectOpponentDialog from '../components/game/SelectOpponentDialog';
import DesktopOpponentLayout from '../components/game/DesktopOpponentLayout';
import { TurnBanner, DeclarationBanner, LeftPlayerBanner, PassTurnBanner, ChallengeBanner } from '../components/game/StatusBanner';
import ChallengeHalfSuitDialog from '../components/game/ChallengeHalfSuitDialog';
import ChallengeResponsePopup from '../components/game/ChallengeResponsePopup';
import SelectTeammateDialog from '../components/game/SelectTeammateDialog';
import ConfirmationModal from '../components/ui/ConfirmationModal';

// Linear interpolation helper for continuous sizing
const lerp = (min: number, max: number, t: number) => min + (max - min) * t;

const EMPTY_HAND: Card[] = [];

// Deadlines (leave countdown, challenge window) are enforced by the server; a client only nudges it
// when its own countdown hits zero. Retry with backoff in case the server says "not yet" (clock
// skew) and give up after a few tries so an outage can't turn into a request loop.
const DEADLINE_RETRY_DELAYS_MS = [0, 5_000, 15_000, 45_000];
interface DeadlineAttempts { deadline: number; attempts: number; lastAt: number }
const shouldNudgeDeadline = (state: DeadlineAttempts, deadline: number): boolean => {
  if (state.deadline !== deadline) {
    state.deadline = deadline;
    state.attempts = 0;
    state.lastAt = 0;
  }
  if (state.attempts >= DEADLINE_RETRY_DELAYS_MS.length) return false;
  if (Date.now() - state.lastAt < DEADLINE_RETRY_DELAYS_MS[state.attempts]) return false;
  state.attempts += 1;
  state.lastAt = Date.now();
  return true;
};

const GamePage: React.FC = () => {
  const { gameId } = useParams<{ gameId: string }>();
  const [lobby, setLobby] = useState<Lobby | null>(null);
  const [lobbyLoaded, setLobbyLoaded] = useState(false);
  const [game, setGame] = useState<Game | null>(null);
  // Which game doc the `game` state came from, and whether that doc was missing
  const [gameSnapshot, setGameSnapshot] = useState<{ id: string; missing: boolean } | null>(null);
  const [privateHand, setPrivateHand] = useState<{ gameId: string; cards: Card[] } | null>(null);
  const { user } = useAuth();
  const navigate = useNavigate();
  const { isDesktop } = useBreakpoint();

  const [showSelectOpponent, setShowSelectOpponent] = useState(false);
  const [showSelectTeammate, setShowSelectTeammate] = useState(false);
  const [selectedOpponent, setSelectedOpponent] = useState<string>('');
  const [selectedSuit, setSelectedSuit] = useState<Card['suit']>('spades');
  const [selectedRank, setSelectedRank] = useState<Card['rank']>('A');
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [isAsking, setIsAsking] = useState(false);
  const [declareError, setDeclareError] = useState<string>('');
  const [isDeclaring, setIsDeclaring] = useState(false);
  const [declarationAssignments, setDeclarationAssignments] = useState<{ [cardKey: string]: string }>({});
  const [localPlayerHand, setLocalPlayerHand] = useState<Card[]>([]);
  const [sortMethod, setSortMethod] = useState<SortMethod>('suit_rank_asc');
  const [toast, setToast] = useState<{ message: string; visible: boolean }>({ message: '', visible: false });
  const [leaveCountdown, setLeaveCountdown] = useState<number | null>(null);
  // The game the leave confirmation was opened for (it must not carry over to a rematch)
  const [leaveConfirmGameId, setLeaveConfirmGameId] = useState<string | null>(null);
  const [windowWidth, setWindowWidth] = useState(typeof window !== 'undefined' ? window.innerWidth : 1024);
  const [showChallengeDialog, setShowChallengeDialog] = useState(false);
  const [challengeTimeRemaining, setChallengeTimeRemaining] = useState(CHALLENGE_TIMEOUT_SECONDS);
  const forfeitAttemptsRef = useRef<DeadlineAttempts>({ deadline: 0, attempts: 0, lastAt: 0 });
  const challengeTimeoutAttemptsRef = useRef<DeadlineAttempts>({ deadline: 0, attempts: 0, lastAt: 0 });
  const repairedLobbyRef = useRef(false);

  useEffect(() => { logPageView('Game', gameId); }, [gameId]);

  // Log game over event when game ends
  const gameOverLoggedRef = useRef<string | null>(null);
  useEffect(() => {
    if (game?.gameOver && game.id !== gameOverLoggedRef.current) {
      gameOverLoggedRef.current = game.id;
      logGameOver({
        winnerTeam: game.gameOver.winner ?? -1, // -1 = tie
        score0: game.scores[0] ?? 0,
        score1: game.scores[1] ?? 0,
        turnCount: game.turns?.length ?? 0,
        declarationCount: game.declarations?.length ?? 0,
        playerCount: game.players?.length ?? 0,
      });
    }
  }, [game?.gameOver, game?.id]);

  // Track window width continuously for responsive card sizing
  useEffect(() => {
    const handleResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Calculate responsive factor (0 = mobile, 1 = desktop) based on window width
  const responsiveFactor = Math.min(1, Math.max(0, (windowWidth - 480) / (1024 - 480)));

  // Get continuous card dimensions based on window width
  const cardDimensions: CardDimensions = useMemo(() => {
    const cardWidth = lerp(60, 120, responsiveFactor);
    const cardHeight = lerp(84, 168, responsiveFactor);
    return {
      cardWidth,
      cardHeight,
      radius: lerp(600, 1500, responsiveFactor),
      angleStep: lerp(1.5, 2, responsiveFactor),
      indexRotationFactor: lerp(0.3, 0.5, responsiveFactor),
      translateYFactor: lerp(2, 5, responsiveFactor),
      bottomOffset: cardHeight * -0.24,
      containerHeight: cardHeight * 1.1,
      cardSpacing: cardWidth * 0.5,
      minWidth: lerp(150, 250, responsiveFactor),
      maxWidth: lerp(320, 1000, responsiveFactor),
    };
  }, [responsiveFactor]);

  // Use the card drag hook
  const { dragState, dragCardRef, handleDragStart } = useCardDrag(
    localPlayerHand,
    setLocalPlayerHand,
    cardDimensions
  );

  useEffect(() => {
    if (toast.visible) {
      const timer = setTimeout(() => {
        setToast(prev => ({ ...prev, visible: false }));
      }, 2000);
      return () => clearTimeout(timer);
    }
  }, [toast.visible]);

  // Wait for auth: listeners opened before sign-in are rejected by the security rules
  const uid = user?.uid;
  // A listener that errors stops for good; these reopen it after a backoff
  const { attempt: lobbyAttempt, retry: retryLobby } = useRetry();
  const { attempt: gameAttempt, retry: retryGame } = useRetry();
  const { attempt: handAttempt, retry: retryHand } = useRetry();

  useEffect(() => {
    if (!gameId || !uid) return;
    return subscribeToLobby(gameId, (lobbyData) => {
      setLobby(lobbyData);
      setLobbyLoaded(true);
    }, retryLobby);
  }, [gameId, uid, lobbyAttempt, retryLobby]);

  // Follow the lobby's current game. Only resubscribes when the game itself changes (e.g. a
  // replay), not on every lobby update. The previous game stays on screen until the next loads.
  const onGoingGameId = lobby?.onGoingGame ?? null;
  useEffect(() => {
    if (!onGoingGameId || !uid) return;
    return subscribeToGame(onGoingGameId, (gameData) => {
      setGame(gameData);
      setGameSnapshot({ id: onGoingGameId, missing: gameData === null });
    }, retryGame); // couldn't read it (not the same as it not existing): keep what we have and try again
  }, [onGoingGameId, uid, gameAttempt, retryGame]);

  const isPlayer = (!!user && game?.players?.includes(user.uid)) || false;
  const hasLegacyHands = !!game?.playerHands;
  const currentGameDocId = game?.id;

  // Your hand lives in a private doc only you can read (older games kept it on the game doc)
  useEffect(() => {
    if (!currentGameDocId || !uid || !isPlayer || hasLegacyHands) return;
    return subscribeToHand(currentGameDocId, uid, (cards) => {
      setPrivateHand({ gameId: currentGameDocId, cards: cards ?? [] });
    }, retryHand); // on failure keep the last known hand (never flash an empty one) and try again
  }, [currentGameDocId, uid, isPlayer, hasLegacyHands, handAttempt, retryHand]);

  const loading = !lobbyLoaded || (!!onGoingGameId && !gameSnapshot);
  // The lobby points at a game doc that no longer exists (left behind by an older version)
  const gameIsMissing = !!onGoingGameId && gameSnapshot?.id === onGoingGameId && gameSnapshot.missing;
  const isLobbyMember = !!user && !!lobby?.players.includes(user.uid);

  // Leave the game page when there's no game to show
  useEffect(() => {
    if (loading || !gameId) return;
    if (!lobby) {
      navigate('/', { replace: true });
      return;
    }
    if (!onGoingGameId) {
      // A lobby marked as playing with no game would bounce between pages: put it back to waiting
      if (lobby.status === 'playing' && isLobbyMember && !repairedLobbyRef.current) {
        repairedLobbyRef.current = true;
        returnToLobby(gameId).catch(error => console.error('Failed to reset lobby:', error))
          .finally(() => navigate(`/lobby/${gameId}`, { replace: true }));
        return;
      }
      navigate(`/lobby/${gameId}`, { replace: true });
      return;
    }
    if (gameIsMissing) {
      // Spectators: the lobby page doesn't send them back here
      if (!isLobbyMember) {
        navigate(`/lobby/${gameId}`, { replace: true });
        return;
      }
      // Members: put the lobby back into the waiting state *first*, otherwise the lobby page
      // (still "playing") sends them straight back here. If that fails, go home instead of looping.
      if (repairedLobbyRef.current) return;
      repairedLobbyRef.current = true;
      returnToLobby(gameId, onGoingGameId).then(
        () => navigate(`/lobby/${gameId}`, { replace: true }),
        (error) => {
          console.error('Failed to reset lobby:', error);
          navigate('/', { replace: true });
        }
      );
    }
  }, [loading, lobby, onGoingGameId, gameIsMissing, isLobbyMember, gameId, navigate]);

  const isInDeclarePhase = game?.declarePhase?.active || false;

  useEffect(() => {
    if (!isInDeclarePhase) {
      setDeclarationAssignments({});
      setDeclareError('');
    }
  }, [isInDeclarePhase]);

  // Handle countdown timer when a player has left
  const leftPlayer = game?.leftPlayer ?? null;
  const gameIsOver = !!game?.gameOver;
  useEffect(() => {
    if (!leftPlayer || gameIsOver || !currentGameDocId) {
      setLeaveCountdown(null);
      return;
    }

    const updateCountdown = () => {
      const elapsed = Date.now() - leftPlayer.odAt;
      const remaining = Math.max(0, LEAVE_TIMEOUT_SECONDS - Math.floor(elapsed / 1000));
      setLeaveCountdown(remaining);

      // Out of time: ask the server to end the game
      if (remaining === 0 && isPlayer && shouldNudgeDeadline(forfeitAttemptsRef.current, leftPlayer.odAt)) {
        if (forfeitAttemptsRef.current.attempts === 1) logGameForfeited();
        forfeitGame(currentGameDocId);
      }
    };

    updateCountdown();
    const interval = setInterval(updateCountdown, 1000);

    return () => clearInterval(interval);
  }, [leftPlayer, gameIsOver, currentGameDocId, isPlayer]);

  // Handle challenge countdown timer
  const challengeStartedAt = game?.challengePhase?.active ? game.challengePhase.startedAt : null;
  useEffect(() => {
    if (challengeStartedAt === null || !currentGameDocId) {
      setChallengeTimeRemaining(CHALLENGE_TIMEOUT_SECONDS);
      return;
    }

    const updateCountdown = () => {
      const elapsed = Date.now() - challengeStartedAt;
      const remaining = Math.max(0, CHALLENGE_TIMEOUT_SECONDS - Math.floor(elapsed / 1000));
      setChallengeTimeRemaining(remaining);

      // Time's up: unanswered players pass and the challenger has to declare
      if (remaining === 0 && isPlayer && !isInDeclarePhase &&
          shouldNudgeDeadline(challengeTimeoutAttemptsRef.current, challengeStartedAt)) {
        resolveChallengeTimeout(currentGameDocId);
      }
    };

    updateCountdown();
    const interval = setInterval(updateCountdown, 1000);

    return () => clearInterval(interval);
  }, [challengeStartedAt, currentGameDocId, isPlayer, isInDeclarePhase]);

  const playersArray = useMemo(() => game?.players || [], [game?.players]);
  const usersData = useUsers(playersArray);

  const getUsername = (playerId: string) => usersData.get(playerId)?.username || `Player ${playerId.slice(0, 8)}`;
  const getUserColor = (playerId: string) => getUserColorHex(usersData.get(playerId)?.color || 'slate');

  const handCounts = useMemo(() => (game ? getHandCounts(game) : {}), [game]);
  const isMyTurn = (!!user && isPlayer && game?.currentTurn === user.uid) || false;
  const myHandIsEmpty = (!!user && isPlayer && (handCounts[user.uid] ?? 0) === 0) || false;

  // Challenge mode computed values
  const myTeam = user && game ? getPlayerTeam(game, user.uid) : undefined;
  const isInChallengePhase = game?.challengePhase?.active || false;
  const isChallenger = isPlayer && game?.challengePhase?.challengerId === user?.uid;
  const isChallengedTeam = isPlayer && game?.challengePhase?.challengedTeam === myTeam;
  const challengerMustDeclare = game?.challengePhase?.challengerMustDeclare || false;
  const myResponse = user && game?.challengePhase?.responses ? (game.challengePhase.responses[user.uid] ?? null) : null;

  // Can challenge: challenge mode enabled, it's the other team's turn and they haven't acted yet
  const canChallenge = !!(
    game?.challengeMode &&
    isPlayer &&
    !isMyTurn &&
    myTeam !== undefined &&
    game.teams[game.currentTurn] !== myTeam &&
    isPlayerAlive(game, user?.uid || '') &&
    !game.turnActed &&
    !game.declarePhase?.active &&
    !game.challengePhase?.active &&
    !game.leftPlayer &&
    !game.gameOver
  );

  const teammates = useMemo(() => {
    if (!game || !user) return [];
    return getTeammates(game, user.uid);
  }, [game, user]);

  // Your own cards, as the server has them
  const serverPlayerHand = useMemo(() => {
    if (!isPlayer || !game || !user) return EMPTY_HAND;
    if (game.playerHands) return game.playerHands[user.uid] ?? EMPTY_HAND;
    return privateHand?.gameId === game.id ? privateHand.cards : EMPTY_HAND;
  }, [game, isPlayer, user, privateHand]);

  // Keep the locally arranged hand, but pick up any cards gained or lost
  useEffect(() => {
    setLocalPlayerHand(prev => {
      const prevKeys = prev.map(getCardKey).sort().join(',');
      const newKeys = serverPlayerHand.map(getCardKey).sort().join(',');
      return prevKeys !== newKeys ? sortCards(serverPlayerHand, sortMethod) : prev;
    });
  }, [serverPlayerHand, sortMethod]);

  // Don't carry a half-finished question over into a later turn
  useEffect(() => {
    if (!isMyTurn) {
      setSelectedOpponent('');
      setShowSelectOpponent(false);
    }
  }, [isMyTurn]);

  if (loading || !user) {
    return <div className="flex items-center justify-center h-screen">Loading game...</div>;
  }

  if (!lobby || !lobby.onGoingGame || !game || gameIsMissing) {
    // The effects above navigate away
    return null;
  }

  const playerHand = localPlayerHand;
  const opponents = isPlayer ? getOpponents(game, user.uid) : [];
  // Everyone else in seat order, starting with the player after you; spectators see the whole table
  const myIndex = isPlayer ? game.players.indexOf(user.uid) : -1;
  const allOtherPlayers = myIndex >= 0
    ? [...game.players.slice(myIndex + 1), ...game.players.slice(0, myIndex)]
    : game.players;
  const seatedUserId = isPlayer ? user.uid : undefined;

  // With no cards you pass to a teammate; once your whole team is out, you pick an opponent
  const passToOpponent = isPlayer && !teammates.some(playerId => (handCounts[playerId] ?? 0) > 0);
  const passTurnCandidates = passToOpponent ? opponents : teammates;

  const isDeclaree = isPlayer && game.declarePhase?.declareeId === user.uid;
  const isGameOver = !!game.gameOver;

  // Endgame (Pagat): once your opponents are out of cards nobody can be asked, and whoever has the
  // turn on your team must declare everything that's left, alone, even holding no cards themselves
  const opponentsOut = isPlayer && opponents.length > 0 && opponents.every(playerId => (handCounts[playerId] ?? 0) === 0);
  const isEndgameDeclarer = opponentsOut && isMyTurn;
  // With no cards you normally hand the turn on (not in the endgame: then you declare)
  const mustPassTurn = isMyTurn && myHandIsEmpty && !isInDeclarePhase && !opponentsOut;

  // Whether you may declare right now (mirrors the server's check)
  const declarationMode = game.declarationMode || 'own-turn';
  const pausedForSomeoneElse = !!game.leftPlayer &&
    !(game.leftPlayer.reason === 'inactive' && game.leftPlayer.odId === user.uid);
  const canDeclare = isPlayer && !isGameOver && !pausedForSomeoneElse && (
    opponentsOut ? isMyTurn :
    declarationMode === 'anytime' ||
    (declarationMode === 'team-turn' ? game.teams[game.currentTurn] === myTeam : isMyTurn)
  );
  const canDeclareWithoutCards = isPlayerAlive(game, user.uid) || isEndgameDeclarer;
  // There's nobody left to ask in the endgame
  const canAskNow = isMyTurn && !opponentsOut;
  const winningTeam = game.gameOver?.winner ?? null; // null = tie
  const isHost = lobby.createdBy === user.uid;
  // Rematches are played by whoever is in the lobby now, so count their votes
  const nonHostPlayers = lobby.players.filter(p => p !== lobby.createdBy);
  const replayVoteCount = game.replayVotes?.filter(v => nonHostPlayers.includes(v)).length || 0;
  const hasVotedForReplay = game.replayVotes?.includes(user.uid) || false;

  const handleShuffle = () => {
    setLocalPlayerHand(prev => {
      const shuffled = [...prev];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      return shuffled;
    });
    logHandShuffled();
    setToast({ message: 'Shuffled!', visible: true });
  };

  const handleSort = () => {
    const nextMethod = getNextSortMethod(sortMethod);
    setSortMethod(nextMethod);
    setLocalPlayerHand(currentHand => sortCards(currentHand, nextMethod));
    logHandSorted(nextMethod);
    setToast({ message: `Ordered by ${getSortMethodLabel(nextMethod)}!`, visible: true });
  };

  const handleAskForCard = async () => {
    if (!isPlayer || isAsking) return;

    setErrorMessage('');
    setIsAsking(true);

    const card: Card = {
      suit: selectedSuit,
      rank: selectedRank,
      halfSuit: getHalfSuitFromCard(selectedSuit, selectedRank)
    };

    const result = await askForCard(game.id, selectedOpponent, card);

    if (!result.success) {
      setErrorMessage(result.error || 'An error occurred');
    } else {
      logCardAsked(card.halfSuit);
      setSelectedOpponent('');
      setErrorMessage('');
    }

    setIsAsking(false);
  };

  const handlePassTurnToTeammate = async (recipientId: string) => {
    if (!isPlayer) return;

    setShowSelectTeammate(false);
    const result = await passTurnToTeammate(game.id, recipientId);

    if (!result.success) {
      setDeclareError(result.error || 'An error occurred');
    } else {
      logTurnPassed();
    }
  };

  const canAskForCard = (): boolean => {
    if (!isPlayer || !selectedOpponent) return false;
    if (game.declarePhase?.active) return false;
    if (isGameOver) return false;

    const cardHalfSuit = getHalfSuitFromCard(selectedSuit, selectedRank);

    // Must belong to the half-suit
    if (!belongsToHalfSuit(playerHand, cardHalfSuit)) return false;

    // Check if we already have the card (only block if bluff mode is disabled)
    const alreadyHaveCard = playerHand.some(c => c.suit === selectedSuit && c.rank === selectedRank);
    if (alreadyHaveCard && !game.bluffQuestions) return false;

    return true;
  };

  const handleDeclare = async () => {
    if (!isPlayer || isDeclaring) return;

    setDeclareError('');
    setIsDeclaring(true);
    setDeclarationAssignments({});

    const result = await startDeclaration(game.id);

    if (!result.success) {
      setDeclareError(result.error || 'An error occurred');
    } else {
      logDeclarationStarted();
    }
    setIsDeclaring(false);
  };

  const handleAbortDeclaration = async () => {
    if (!isPlayer) return;

    setDeclareError('');
    setIsDeclaring(true);

    const result = await abortDeclaration(game.id);

    if (!result.success) {
      setDeclareError(result.error || 'An error occurred');
    } else {
      logDeclarationAborted();
    }

    setIsDeclaring(false);
  };

  const handleSelectHalfSuit = async (halfSuit: Card['halfSuit']) => {
    if (!isPlayer) return;

    setDeclareError('');
    setIsDeclaring(true);
    setDeclarationAssignments({});

    const result = await selectDeclarationHalfSuit(game.id, halfSuit);

    if (!result.success) {
      setDeclareError(result.error || 'An error occurred');
    }

    setIsDeclaring(false);
  };

  const handleSelectTeam = async (team: 0 | 1) => {
    if (!isPlayer) return;

    setDeclareError('');
    setIsDeclaring(true);
    setDeclarationAssignments({});

    const result = await selectDeclarationTeam(game.id, team);

    if (!result.success) {
      setDeclareError(result.error || 'An error occurred');
    }

    setIsDeclaring(false);
  };

  const handleAssignCard = (cardKey: string, playerId: string) => {
    setDeclarationAssignments(prev => ({
      ...prev,
      [cardKey]: playerId
    }));
  };

  const handleFinishDeclaration = async () => {
    if (!isPlayer || isDeclaring) return;

    const declarationHalfSuit = game.declarePhase?.selectedHalfSuit;
    const declarationTeam = game.declarePhase?.selectedTeam;

    if (!declarationHalfSuit || declarationTeam === undefined) return;

    setDeclareError('');
    setIsDeclaring(true);

    const result = await finishDeclaration(
      game.id,
      declarationHalfSuit,
      declarationTeam,
      declarationAssignments
    );

    if (!result.success) {
      setDeclareError(result.error || 'An error occurred');
    } else {
      logDeclarationCompleted({ halfSuit: declarationHalfSuit, team: declarationTeam });
      setDeclarationAssignments({});
    }

    setIsDeclaring(false);
  };

  // Challenge handlers
  const handleStartChallenge = async (halfSuit: Card['halfSuit']) => {
    if (!isPlayer) return;

    setShowChallengeDialog(false);

    const result = await startChallenge(game.id, halfSuit);

    if (!result.success) {
      setDeclareError(result.error || 'An error occurred');
    } else {
      logChallengeStarted(halfSuit);
    }
  };

  const handleRespondToChallenge = async (response: 'pass' | 'declare') => {
    if (!isPlayer) return;

    const result = await respondToChallenge(game.id, response);

    if (!result.success) {
      setDeclareError(result.error || 'An error occurred');
    } else {
      logChallengeResponded(response);
    }
  };

  const handleReturnToLobby = async () => {
    if (!gameId) return;
    try {
      await returnToLobby(gameId, game.id);
      logReturnToLobby();
    } catch (error) {
      console.error('Failed to return to lobby:', error);
    }
  };

  const handleReplay = async () => {
    if (!gameId || !isHost) return;
    try {
      await replayGame(gameId, game.id);
      logReplayStarted();
    } catch (error) {
      console.error('Failed to replay game:', error);
    }
  };

  const handleVoteForReplay = async () => {
    if (!isPlayer || hasVotedForReplay) return;
    const result = await voteForReplay(game.id);
    if (!result.success) {
      console.error('Failed to vote for replay:', result.error);
    } else {
      logReplayVoted();
    }
  };

  const handleLeaveGame = async () => {
    if (!isPlayer) {
      navigate('/');
      return;
    }
    const result = await leaveGame(game.id);
    if (result.success) {
      logGameLeft();
      navigate('/');
    } else {
      console.error('Failed to leave game:', result.error);
    }
  };

  return (
    <div className="min-h-screen w-screen overflow-auto bg-background flex flex-col">
      <SEO
        title={`Playing: ${lobby.name}`}
        description="Active Fish card game in progress."
        noindex={true}
      />
      <Header
        type="game"
        roomName={lobby.name}
        className="bg-background/95 backdrop-blur shrink-0"
      />

      {/* Status Banners */}
      {!isGameOver && (
        <>
          {/* Left Player Warning Banner */}
          {game.leftPlayer && (
            <LeftPlayerBanner
              leftPlayerId={game.leftPlayer.odId}
              leftReason={game.leftPlayer.reason || 'left'}
              leaveCountdown={leaveCountdown}
              isCurrentUser={game.leftPlayer.odId === user?.uid}
              getUsername={getUsername}
            />
          )}

          {/* Current Turn Banner - show PassTurnBanner if it's my turn but I have no cards */}
          {!game.leftPlayer && mustPassTurn && (
            <PassTurnBanner
              passToOpponent={passToOpponent}
              onPassTurnClick={() => setShowSelectTeammate(true)}
            />
          )}
          {!game.leftPlayer && !mustPassTurn && (
            <TurnBanner
              isMyTurn={isMyTurn}
              currentTurnPlayerId={game.currentTurn}
              isInDeclarePhase={isInDeclarePhase}
              getUsername={getUsername}
              getUserColor={getUserColor}
              onAskClick={opponentsOut ? undefined : () => setShowSelectOpponent(true)}
            />
          )}

          {/* Declaration Banner */}
          {isInDeclarePhase && (
            <DeclarationBanner
              isDeclaree={isDeclaree}
              declareeId={game.declarePhase?.declareeId || ''}
              getUsername={getUsername}
            />
          )}

          {/* Challenge Banner */}
          {isInChallengePhase && game.challengePhase && (
            <ChallengeBanner
              isChallenger={isChallenger}
              isChallengedTeam={isChallengedTeam}
              challengerMustDeclare={challengerMustDeclare}
              challengerName={getUsername(game.challengePhase.challengerId)}
              halfSuit={game.challengePhase.selectedHalfSuit}
              timeRemaining={challengeTimeRemaining}
            />
          )}
        </>
      )}

      <div className="flex-1 flex flex-col lg:flex-row overflow-hidden">
        {/* Left Sidebar - Chat (hidden on mobile) */}
        <div className="hidden lg:block w-72 shrink-0 p-3">
          <ChatBox chatId={gameId!} className="border border-gray-200" title="Game Chat" gameTurns={game?.turns} declarations={game?.declarations} getUsername={getUsername} currentTurn={game?.currentTurn} since={lobby.createdAt} />
        </div>

        {/* Center - Game Area */}
        <div className="flex-1 flex flex-col relative overflow-hidden">

          {isGameOver ? (
            <GameOverCard
              game={game}
              winningTeam={winningTeam}
              userId={user?.uid}
              isPlayer={isPlayer}
              isHost={isHost}
              replayVoteCount={replayVoteCount}
              nonHostPlayersCount={nonHostPlayers.length}
              hasVotedForReplay={hasVotedForReplay}
              onReplay={handleReplay}
              onVoteForReplay={handleVoteForReplay}
              onReturnToLobby={handleReturnToLobby}
              getUsername={getUsername}
              getUserColor={getUserColor}
            />
          ) : (
            <>
              {/* Mobile/Tablet: Compact grid layout for opponents */}
              {!isDesktop ? (
                <div className="p-2">
                  <MobileOpponentGrid
                    opponents={opponents}
                    allOtherPlayers={allOtherPlayers}
                    currentTurn={game.currentTurn}
                    teams={game.teams}
                    handCounts={handCounts}
                    isMyTurn={isMyTurn}
                    isInDeclarePhase={isInDeclarePhase}
                    onSelectOpponent={setSelectedOpponent}
                    getUsername={getUsername}
                    getUserColor={getUserColor}
                    userId={seatedUserId}
                  />
                </div>
              ) : (
                /* Desktop: Circular layout for opponents */
                <DesktopOpponentLayout
                  allOtherPlayers={allOtherPlayers}
                  opponents={opponents}
                  game={game}
                  userId={seatedUserId}
                  isMyTurn={isMyTurn}
                  isInDeclarePhase={isInDeclarePhase}
                  onSelectOpponent={setSelectedOpponent}
                  getUsername={getUsername}
                  getUserColor={getUserColor}
                />
              )}

              {/* Declaration Overlay */}
              {isInDeclarePhase && isDeclaree && (
                <DeclarationOverlay
                  game={game}
                  user={user}
                  declarationHalfSuit={game.declarePhase?.selectedHalfSuit ?? null}
                  declarationTeam={game.declarePhase?.selectedTeam ?? null}
                  declarationAssignments={declarationAssignments}
                  isDeclaring={isDeclaring}
                  declareError={declareError}
                  onSelectHalfSuit={handleSelectHalfSuit}
                  onSelectTeam={handleSelectTeam}
                  onAssignCard={handleAssignCard}
                  onFinishDeclaration={handleFinishDeclaration}
                  onAbortDeclaration={handleAbortDeclaration}
                  getUsername={getUsername}
                  getUserColor={getUserColor}
                />
              )}

              {/* Ask Card UI - centered when selecting opponent */}
              {isMyTurn && !isInDeclarePhase && selectedOpponent && (
                <AskCardDialog
                  selectedSuit={selectedSuit}
                  selectedRank={selectedRank}
                  onSuitChange={setSelectedSuit}
                  onRankChange={setSelectedRank}
                  onAsk={handleAskForCard}
                  onCancel={() => setSelectedOpponent('')}
                  canAsk={canAskForCard()}
                  isAsking={isAsking}
                  errorMessage={errorMessage}
                  playerHand={playerHand}
                  bluffQuestions={game?.bluffQuestions}
                />
              )}
            </>
          )}

          {/* Desktop only: Fan layout player hand */}
          {isDesktop && isPlayer && playerHand.length > 0 && (
            <PlayerHand
              playerHand={playerHand}
              cardDimensions={cardDimensions}
              responsiveFactor={responsiveFactor}
              isDesktop={isDesktop}
              dragState={dragState}
              onDragStart={handleDragStart}
            />
          )}

          {/* Dragged Card Visual */}
          {dragState && dragCardRef.current && (() => {
            const { cardWidth: dragCardWidth, cardHeight: dragCardHeight } = cardDimensions;
            return (
              <div
                className="fixed z-50 pointer-events-none"
                style={{
                  left: dragState.isDropping ? dragState.dropX : dragState.currentX - dragState.offsetX,
                  top: dragState.isDropping ? dragState.dropY : dragState.currentY - dragState.offsetY,
                  width: dragCardWidth,
                  height: dragCardHeight,
                  transform: dragState.isDropping
                    ? `rotate(${dragState.dropRotation}deg) scale(1.0)`
                    : 'scale(1.1)',
                  filter: 'drop-shadow(0 10px 20px rgba(0,0,0,0.5))',
                  transition: dragState.isDropping ? 'all 0.2s ease-out' : 'none',
                  zIndex: 100
                }}
              >
                <img
                  src={dragCardRef.current.imageSrc}
                  alt=""
                  width={dragCardWidth}
                  height={dragCardHeight}
                  draggable={false}
                  style={{
                    width: dragCardWidth,
                    height: dragCardHeight,
                    objectFit: 'contain',
                    pointerEvents: 'none',
                    userSelect: 'none',
                  } as React.CSSProperties}
                />
              </div>
            );
          })()}
        </div>

        {/* Right Sidebar - Options (hidden on mobile) */}
        <div className="hidden lg:block w-56 shrink-0 p-3">
          <GameSidebar
            game={game}
            lobby={lobby}
            user={user}
            isHost={isHost}
            isPlayer={isPlayer}
            isMyTurn={canAskNow}
            isInDeclarePhase={isInDeclarePhase}
            isInChallengePhase={isInChallengePhase}
            isGameOver={isGameOver}
            isDeclaring={isDeclaring}
            declareError={declareError}
            isPlayerAlive={canDeclareWithoutCards}
            hasLeftPlayer={!!game.leftPlayer}
            canChallenge={canChallenge}
            canDeclare={canDeclare}
            onLeaveGame={() => setLeaveConfirmGameId(game.id)}
            onReturnToLobby={handleReturnToLobby}
            onDeclare={handleDeclare}
            onChallenge={() => setShowChallengeDialog(true)}
            onAsk={() => setShowSelectOpponent(true)}
            onShuffle={handleShuffle}
            onSort={handleSort}
            sortToast={toast}
          />
        </div>

        {/* Mobile: Player Hand, Game Info and Chat at bottom */}
        <div className="lg:hidden flex flex-col shrink-0">
          {/* Mobile Player Hand */}
          {isPlayer && playerHand.length > 0 && (
            <div className="border-t border-gray-200 bg-gray-50">
              <MobilePlayerHand playerHand={playerHand} />
            </div>
          )}
          {/* Mobile Game Info */}
          <GameInfoSheet
            game={game}
            lobby={lobby}
            user={user}
            isHost={isHost}
            isPlayer={isPlayer}
            isMyTurn={canAskNow}
            isInDeclarePhase={isInDeclarePhase}
            isInChallengePhase={isInChallengePhase}
            isGameOver={isGameOver}
            isDeclaring={isDeclaring}
            declareError={declareError}
            onLeaveGame={() => setLeaveConfirmGameId(game.id)}
            onReturnToLobby={handleReturnToLobby}
            onDeclare={handleDeclare}
            onChallenge={() => setShowChallengeDialog(true)}
            onAsk={() => setShowSelectOpponent(true)}
            isPlayerAlive={canDeclareWithoutCards}
            canChallenge={canChallenge}
            canDeclare={canDeclare}
            onShuffle={handleShuffle}
            onSort={handleSort}
            sortToast={toast}
          />
          {/* Mobile Chat */}
          <div className="p-2 border-t border-gray-200">
            <ChatBox chatId={gameId!} className="border border-gray-200 rounded-lg h-40" title="Game Chat" gameTurns={game?.turns} declarations={game?.declarations} getUsername={getUsername} currentTurn={game?.currentTurn} since={lobby.createdAt} />
          </div>
        </div>
      </div>

      {/* Select Opponent Dialog */}
      {game && isMyTurn && !isInDeclarePhase && showSelectOpponent && !selectedOpponent && (
        <SelectOpponentDialog
          opponents={opponents}
          teams={game.teams}
          handCounts={handCounts}
          onSelectOpponent={(playerId) => {
            setSelectedOpponent(playerId);
            setShowSelectOpponent(false);
          }}
          onCancel={() => setShowSelectOpponent(false)}
          getUsername={getUsername}
          getUserColor={getUserColor}
        />
      )}

      {/* Select Teammate Dialog (for passing turn when you have no cards) */}
      {game && mustPassTurn && showSelectTeammate && (
        <SelectTeammateDialog
          teammates={passTurnCandidates}
          passToOpponent={passToOpponent}
          teams={game.teams}
          handCounts={handCounts}
          onSelectTeammate={handlePassTurnToTeammate}
          onCancel={() => setShowSelectTeammate(false)}
          getUsername={getUsername}
          getUserColor={getUserColor}
        />
      )}

      {/* Leave Confirmation Modal */}
      <ConfirmationModal
        isOpen={leaveConfirmGameId === game.id}
        title="Leave Game?"
        message={`Are you sure you want to leave this game? Your team will forfeit if no one returns within ${LEAVE_TIMEOUT_SECONDS} seconds.`}
        confirmLabel="Leave"
        onConfirm={() => {
          setLeaveConfirmGameId(null);
          if (leaveConfirmGameId === game.id) handleLeaveGame();
        }}
        onCancel={() => setLeaveConfirmGameId(null)}
      />

      {/* Challenge Half-Suit Selection Dialog */}
      {showChallengeDialog && game && (
        <ChallengeHalfSuitDialog
          completedHalfsuits={game.completedHalfsuits}
          onSelect={handleStartChallenge}
          onCancel={() => setShowChallengeDialog(false)}
        />
      )}

      {/* Challenge Response Popup for challenged team members */}
      {/* Hidden once a teammate has started declaring: nobody else can respond then */}
      {isInChallengePhase && isChallengedTeam && !challengerMustDeclare && !isInDeclarePhase && game?.challengePhase && !game.challengePhase.declareRaceWinner && myResponse === null && (
        <ChallengeResponsePopup
          challengePhase={game.challengePhase}
          challengerName={getUsername(game.challengePhase.challengerId)}
          myResponse={myResponse}
          timeRemaining={challengeTimeRemaining}
          canDeclare={isPlayerAlive(game, user.uid)} /* any player with cards may answer (as the server allows) */
          onPass={() => handleRespondToChallenge('pass')}
          onDeclare={() => handleRespondToChallenge('declare')}
        />
      )}
    </div>
  );
};

export default GamePage;
