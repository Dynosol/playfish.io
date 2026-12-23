import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';

export interface RateLimitConfig {
  maxRequests: number;
  windowMs: number;
}

const RATE_LIMITS: Record<string, RateLimitConfig> = {
  // Chat
  'chat:sendMessage': { maxRequests: 50, windowMs: 60000 },

  // Bot ticks use their own budget so a chain of bot moves can't exhaust a
  // human's ask/declare quota. Pacing is also enforced per game on the server.
  // Bots move about once a second, so one person ticking a bot-heavy game needs more than 50/min
  'game:advanceBot': { maxRequests: 120, windowMs: 60000 },
  'lobby:manageBot': { maxRequests: 30, windowMs: 60000 },

  // Game actions
  'game:askForCard': { maxRequests: 30, windowMs: 60000 },
  'game:passTurnToTeammate': { maxRequests: 20, windowMs: 60000 },
  'game:startDeclaration': { maxRequests: 10, windowMs: 60000 },
  'game:abortDeclaration': { maxRequests: 10, windowMs: 60000 },
  'game:selectDeclarationHalfSuit': { maxRequests: 20, windowMs: 60000 },
  'game:selectDeclarationTeam': { maxRequests: 20, windowMs: 60000 },
  'game:finishDeclaration': { maxRequests: 10, windowMs: 60000 },
  'game:startChallenge': { maxRequests: 10, windowMs: 60000 },
  'game:abortChallenge': { maxRequests: 10, windowMs: 60000 },
  'game:respondToChallenge': { maxRequests: 20, windowMs: 60000 },
  'game:resolveChallengeTimeout': { maxRequests: 20, windowMs: 60000 },
  'game:voteForReplay': { maxRequests: 5, windowMs: 60000 },
  'game:leaveGame': { maxRequests: 5, windowMs: 60000 },
  'game:returnToGame': { maxRequests: 5, windowMs: 60000 },
  'game:forfeitGame': { maxRequests: 3, windowMs: 60000 },

  // Lobby actions
  'lobby:createLobby': { maxRequests: 5, windowMs: 60000 },
  'lobby:joinLobby': { maxRequests: 10, windowMs: 60000 },
  'lobby:leaveLobby': { maxRequests: 10, windowMs: 60000 },
  'lobby:deleteLobby': { maxRequests: 5, windowMs: 60000 },
  'lobby:joinTeam': { maxRequests: 20, windowMs: 60000 },
  'lobby:leaveTeam': { maxRequests: 20, windowMs: 60000 },
  'lobby:swapPlayerTeam': { maxRequests: 20, windowMs: 60000 },
  'lobby:randomizeTeams': { maxRequests: 10, windowMs: 60000 },
  'lobby:updateLobbySettings': { maxRequests: 30, windowMs: 60000 },
  'lobby:startLobby': { maxRequests: 5, windowMs: 60000 },
  'lobby:returnToLobby': { maxRequests: 5, windowMs: 60000 },

  // User actions
  'user:updateUsername': { maxRequests: 5, windowMs: 60000 },
  'user:createOrUpdateUser': { maxRequests: 10, windowMs: 60000 },

  // Feedback
  'feedback:submitFeedback': { maxRequests: 1, windowMs: 60000 },
};

// The host can plug in a faster limiter: on Cloudflare the Worker uses the platform's built-in rate
// limiting (worker/index.ts), so an action no longer needs a Firestore transaction (two round
// trips) just to be counted. It returns true/false, or undefined when it has no limiter for that
// rule, in which case the Firestore check below runs (it's also what Firebase and the tests use).
type FastLimiter = (key: string, config: RateLimitConfig) => Promise<boolean | undefined>;
let fastLimiter: FastLimiter | null = null;
export const setRateLimiter = (limiter: FastLimiter | null): void => {
  fastLimiter = limiter;
};

export async function checkRateLimit(
  userId: string,
  action: string
): Promise<void> {
  const config = RATE_LIMITS[action];
  if (!config) {
    console.warn(`Unknown rate limit action: ${action}`);
    return; // Allow unknown actions (safer default during migration)
  }

  if (fastLimiter) {
    const allowed = await fastLimiter(`${userId}:${action}`, config);
    if (allowed === false) {
      throw new HttpsError(
        'resource-exhausted',
        `Rate limit exceeded. Max ${config.maxRequests} requests per ${config.windowMs / 1000} seconds. Try again shortly.`
      );
    }
    if (allowed === true) return;
  }

  const db = admin.firestore();
  const docId = `${userId}_${action.replace(':', '_')}`;
  const docRef = db.collection('rateLimits').doc(docId);
  const now = Date.now();
  const windowStart = now - config.windowMs;

  await db.runTransaction(async (transaction) => {
    const doc = await transaction.get(docRef);
    let timestamps: number[] = [];

    if (doc.exists) {
      const data = doc.data();
      timestamps = (data?.timestamps || [])
        .filter((ts: number) => ts > windowStart);
    }

    if (timestamps.length >= config.maxRequests) {
      const oldestTimestamp = Math.min(...timestamps);
      const retryAfterMs = oldestTimestamp + config.windowMs - now;

      throw new HttpsError(
        'resource-exhausted',
        `Rate limit exceeded. Max ${config.maxRequests} requests per ${config.windowMs / 1000} seconds. Try again in ${Math.ceil(retryAfterMs / 1000)} seconds.`
      );
    }

    timestamps.push(now);
    transaction.set(docRef, {
      userId,
      action,
      timestamps,
      updatedAt: FieldValue.serverTimestamp()
    });
  });
}
