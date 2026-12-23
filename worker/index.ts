// Cloudflare Worker for playfish.io: serves the built site (./dist) and runs the game server.
// The game server is functions/src, unchanged: wrangler.jsonc aliases firebase-admin and
// firebase-functions to ./shims, which run the same handlers on Workers over Firestore's REST API.
//   POST /api/<callableName>  -> the onCall handler of that name (Firebase callable protocol)
//   cron triggers             -> the onSchedule handlers (see cronForSchedule)
import * as handlers from '../functions/src/index';
import { configureFirestore } from './firestore';
import { serviceAccountTokenSource, type ServiceAccount } from './auth';
import { handleCallable } from './callable';
import { setRateLimiter } from '../functions/src/rateLimiter';
import type { CallableFunction } from './shims/firebase-functions/v2/https';
import type { ScheduleFunction } from './shims/firebase-functions/v2/scheduler';

export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  FIREBASE_PROJECT_ID: string;
  /** Secret: the service account key JSON used to reach Firestore */
  FIREBASE_SERVICE_ACCOUNT?: string;
  /** Local development only: host:port of the Firestore / Auth emulators */
  FIRESTORE_EMULATOR_HOST?: string;
  FIREBASE_AUTH_EMULATOR_HOST?: string;
  // Rate limiting bindings (wrangler.jsonc "ratelimits"): RATE_LIMIT_<n> allows n calls per minute
  [rateLimit: `RATE_LIMIT_${number}`]: RateLimitBinding | undefined;
}

interface RateLimitBinding { limit(options: { key: string }): Promise<{ success: boolean }> }

interface ScheduledController { cron: string; scheduledTime: number }
interface ExecutionContext { waitUntil(promise: Promise<unknown>): void }

const exported = handlers as unknown as Record<string, { __trigger?: string }>;
const callables = new Map<string, CallableFunction<unknown, unknown>>();
const schedules = new Map<string, ScheduleFunction>();
for (const [name, value] of Object.entries(exported)) {
  if (value?.__trigger === 'callable') callables.set(name, value as CallableFunction<unknown, unknown>);
  if (value?.__trigger === 'scheduled') schedules.set(name, value as ScheduleFunction);
}

// "every N minutes" (the only form functions/src uses) -> the cron expression in wrangler.jsonc
export const cronForSchedule = (schedule: string): string => {
  const match = /^every (\d+) minutes?$/.exec(schedule.trim());
  if (!match) throw new Error(`Unsupported schedule: ${schedule}`);
  return match[1] === '1' ? '* * * * *' : `*/${match[1]} * * * *`;
};

let configured = false;
const configure = (env: Env): void => {
  if (configured) return;
  if (env.FIRESTORE_EMULATOR_HOST) {
    configureFirestore({ projectId: env.FIREBASE_PROJECT_ID, emulatorHost: env.FIRESTORE_EMULATOR_HOST });
  } else {
    if (!env.FIREBASE_SERVICE_ACCOUNT) throw new Error('FIREBASE_SERVICE_ACCOUNT secret is not set');
    const account = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT) as ServiceAccount;
    configureFirestore({
      projectId: env.FIREBASE_PROJECT_ID,
      getAccessToken: serviceAccountTokenSource(account, 'https://www.googleapis.com/auth/datastore'),
    });
  }
  // Count calls with Cloudflare's rate limiting instead of a Firestore transaction per call.
  // Rules without a matching binding fall back to the Firestore check.
  setRateLimiter(async (key, config) => {
    if (config.windowMs !== 60_000) return undefined;
    const binding = env[`RATE_LIMIT_${config.maxRequests}`];
    if (!binding) return undefined;
    return (await binding.limit({ key })).success;
  });
  configured = true;
};

const apiError = (status: number, code: string, message: string): Response =>
  new Response(JSON.stringify({ error: { status: code, message } }), {
    status, headers: { 'Content-Type': 'application/json' },
  });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

    const name = url.pathname.slice('/api/'.length);
    const fn = callables.get(name);
    if (!fn) return apiError(404, 'NOT_FOUND', 'Function not found');

    configure(env);
    return handleCallable(request, name, fn, {
      projectId: env.FIREBASE_PROJECT_ID,
      // Unsigned emulator tokens are only ever accepted against the Firestore emulator
      emulator: Boolean(env.FIREBASE_AUTH_EMULATOR_HOST && env.FIRESTORE_EMULATOR_HOST),
    });
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    configure(env);
    const due = [...schedules].filter(([, fn]) => cronForSchedule(fn.schedule) === controller.cron);
    if (due.length === 0) console.warn(`No scheduled handler for cron "${controller.cron}"`);
    for (const [name, fn] of due) {
      ctx.waitUntil(fn.run({ scheduleTime: new Date(controller.scheduledTime).toISOString(), jobName: name })
        .catch(error => console.error(`${name} failed`, error)));
    }
  },
};
