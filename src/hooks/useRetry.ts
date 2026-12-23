import { useCallback, useEffect, useRef, useState } from 'react';

const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 30_000;

// Firestore listeners stop for good after an error, so a failed subscription has to be opened
// again. Put `attempt` in the subscribing effect's dependencies and call `retry()` from its
// error handler: the effect re-runs after a backoff (2s, 4s, 8s … capped at 30s).
export const useRetry = (): { attempt: number; retry: () => void } => {
  const [attempt, setAttempt] = useState(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const retry = useCallback(() => {
    if (timerRef.current) return; // already scheduled
    const delay = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.min(attempt, 4));
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setAttempt(current => current + 1);
    }, delay);
  }, [attempt]);

  return { attempt, retry };
};
