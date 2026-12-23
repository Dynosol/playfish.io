// Stand-in for `firebase-functions/v2/https` on Cloudflare Workers. onCall() only records the
// handler; worker/callable.ts implements the callable wire protocol and auth around it.
import type { DecodedIdToken } from '../../../auth';

export type FunctionsErrorCode =
  | 'ok' | 'cancelled' | 'unknown' | 'invalid-argument' | 'deadline-exceeded' | 'not-found'
  | 'already-exists' | 'permission-denied' | 'resource-exhausted' | 'failed-precondition'
  | 'aborted' | 'out-of-range' | 'unimplemented' | 'internal' | 'unavailable' | 'data-loss'
  | 'unauthenticated';

const HTTP_STATUS: Record<FunctionsErrorCode, number> = {
  'ok': 200, 'cancelled': 499, 'unknown': 500, 'invalid-argument': 400, 'deadline-exceeded': 504,
  'not-found': 404, 'already-exists': 409, 'permission-denied': 403, 'resource-exhausted': 429,
  'failed-precondition': 400, 'aborted': 409, 'out-of-range': 400, 'unimplemented': 501,
  'internal': 500, 'unavailable': 503, 'data-loss': 500, 'unauthenticated': 401,
};

export class HttpsError extends Error {
  readonly httpErrorCode: { canonicalName: string; status: number };

  constructor(readonly code: FunctionsErrorCode, message: string, readonly details?: unknown) {
    super(message);
    this.name = 'HttpsError';
    this.httpErrorCode = { canonicalName: code.toUpperCase().replace(/-/g, '_'), status: HTTP_STATUS[code] ?? 500 };
  }

  toJSON(): { status: string; message: string; details?: unknown } {
    return {
      status: this.httpErrorCode.canonicalName,
      message: this.message,
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

export interface AuthData { uid: string; token: DecodedIdToken; rawToken: string }

export interface CallableRequest<T = any> { // eslint-disable-line @typescript-eslint/no-explicit-any
  data: T;
  auth?: AuthData;
  rawRequest: { headers: Record<string, string | string[] | undefined>; ip?: string };
  acceptsStreaming: boolean;
}

export interface CallableOptions {
  cors?: string | boolean | RegExp | Array<string | RegExp>;
  [option: string]: unknown;
}

export interface CallableFunction<T, Return> {
  __trigger: 'callable';
  options: CallableOptions;
  run(request: CallableRequest<T>): Return;
}

export function onCall<T = any, Return = any>( // eslint-disable-line @typescript-eslint/no-explicit-any
  options: CallableOptions, handler: (request: CallableRequest<T>) => Return): CallableFunction<T, Return>;
export function onCall<T = any, Return = any>( // eslint-disable-line @typescript-eslint/no-explicit-any
  handler: (request: CallableRequest<T>) => Return): CallableFunction<T, Return>;
export function onCall<T, Return>(
  optionsOrHandler: CallableOptions | ((request: CallableRequest<T>) => Return),
  maybeHandler?: (request: CallableRequest<T>) => Return,
): CallableFunction<T, Return> {
  const handler = typeof optionsOrHandler === 'function' ? optionsOrHandler : maybeHandler!;
  const options = typeof optionsOrHandler === 'function' ? {} : optionsOrHandler;
  return { __trigger: 'callable', options, run: request => handler(request) };
}
