import { useEffect } from 'react';
import type { Game } from '@/firebase/gameService';
import { callAdvanceBot } from '@/firebase/functionsClient';

// One human normally wakes the server. If that tab is asleep, the other
// players take over in seat order. A new snapshot cancels all pending timers.
export const useBotTurns = (game: Game | null, uid?: string) => {
  useEffect(() => {
    if (!uid || !game?.bots || game.gameOver || game.leftPlayer || game.declarePhase?.active) return;
    const { bots, challengePhase, players, id } = game;
    const position = players.filter(p => !bots[p]).indexOf(uid);
    if (position < 0) return;
    const pending = challengePhase?.active
      ? players.some(p => bots[p] && challengePhase.responses[p] === null)
      : !!bots[game.currentTurn];
    if (!pending) return;

    const expectedLogLength = game.log?.length ?? 0;
    const challengeWindow = !challengePhase?.active && game.challengeMode && !game.turnActed;
    let cancelled = false;
    let backoff = 1500;
    const wake = async () => {
      try {
        const result = await callAdvanceBot({ gameDocId: id, expectedLogLength });
        if (!cancelled && result.retryAfterMs) {
          timer = window.setTimeout(wake, result.retryAfterMs + 100);
        }
      } catch (error) {
        if (cancelled) return;
        const code = (error as { code?: string }).code;
        if (code === 'functions/not-found' || code === 'functions/permission-denied') return;
        timer = window.setTimeout(wake, backoff);
        backoff = Math.min(15000, backoff * 2);
      }
    };
    let timer = window.setTimeout(wake, (challengeWindow ? 2300 : 1300) + position * 1200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [game, uid]);
};
