import { useCallback, useEffect, useRef, useState } from 'react';

const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 30_000;
// About three minutes of retrying (2+4+8+16+30+30+30+30 s); after that a failure is treated as
// permanent and the page keeps whatever it last had
const MAX_ATTEMPTS = 8;

// Firestore listeners stop for good after an error, so a failed subscription has to be opened
// again. Put `attempt` in the subscribing effect's dependencies and call `retry()` from its
// error handler: the effect re-runs after a backoff (2s, 4s, 8s … capped at 30s), up to
// MAX_ATTEMPTS times.
export const useRetry = (): { attempt: number; retry: () => void } => {
  const [attempt, setAttempt] = useState(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const retry = useCallback(() => {
    if (timerRef.current || attempt >= MAX_ATTEMPTS) return; // already scheduled, or given up
    const delay = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.min(attempt, 4));
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setAttempt(current => current + 1);
    }, delay);
  }, [attempt]);

  return { attempt, retry };
};
