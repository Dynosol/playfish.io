// When the lobby cleanup job should next look at a lobby. Waiting lobbies are checked after 30
// minutes without activity (to be marked stale); anything else after 24 hours (to be expired).
export const LOBBY_STALE_AFTER_MS = 30 * 60 * 1000;
export const LOBBY_EXPIRE_AFTER_MS = 24 * 60 * 60 * 1000;

// Fields every lobby write sets when something happens in the lobby: fresh activity, not stale,
// and `nextCheckAt` so the cleanup job can query `nextCheckAt <= now` instead of scanning lobbies.
export const lobbyActivityFields = (
  status: string,
  now = Date.now()
): { lastActivityAt: number; stale: false; nextCheckAt: number } => ({
  lastActivityAt: now,
  stale: false,
  nextCheckAt: now + (status === 'waiting' ? LOBBY_STALE_AFTER_MS : LOBBY_EXPIRE_AFTER_MS)
});
