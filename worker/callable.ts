// The Firebase callable wire protocol (what httpsCallable / httpsCallableFromURL speak):
// POST {"data": ...} with an optional "Authorization: Bearer <Firebase ID token>", answered with
// {"result": ...} or {"error": {"status", "message", "details?"}} and a matching HTTP status.
import { HttpsError, type CallableFunction, type CallableOptions } from './shims/firebase-functions/v2/https';
import { AuthError, verifyIdToken, type VerifyOptions } from './auth';

const jsonResponse = (body: unknown, status: number, headers: Record<string, string>): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

const corsHeaders = (request: Request, cors: CallableOptions['cors']): Record<string, string> => {
  const origin = request.headers.get('Origin');
  if (!origin) return {};
  // Like firebase-functions, onCall allows any origin unless cors is set
  const rules = cors === undefined || cors === true ? [/.*/] : cors === false ? [] : Array.isArray(cors) ? cors : [cors];
  const allowed = rules.some(rule => (rule instanceof RegExp ? rule.test(origin) : rule === origin));
  return allowed ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : { Vary: 'Origin' };
};

// Undo the client SDK's encoding of 64-bit integers; everything else is plain JSON
const decodeData = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(decodeData);
  if (value && typeof value === 'object') {
    const typed = value as { '@type'?: string; value?: string };
    if (typeof typed['@type'] === 'string' && /Int64Value$/.test(typed['@type'])) return Number(typed.value);
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decodeData(v)]));
  }
  return value;
};

const isHttpsError = (error: unknown): error is HttpsError =>
  error instanceof HttpsError || (typeof error === 'object' && error !== null && 'httpErrorCode' in error && 'code' in error);

export const handleCallable = async (
  request: Request,
  name: string,
  fn: CallableFunction<unknown, unknown>,
  verify: Omit<VerifyOptions, 'now' | 'getKey'>,
): Promise<Response> => {
  const cors = corsHeaders(request, fn.options.cors);

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        ...cors,
        'Access-Control-Allow-Methods': 'POST',
        'Access-Control-Allow-Headers': request.headers.get('Access-Control-Request-Headers') ?? 'Content-Type, Authorization',
        'Access-Control-Max-Age': '3600',
      },
    });
  }

  const fail = (error: HttpsError): Response => jsonResponse({ error: error.toJSON() }, error.httpErrorCode.status, cors);
  const badRequest = () => fail(new HttpsError('invalid-argument', 'Bad Request'));

  if (request.method !== 'POST') return badRequest();
  if (!(request.headers.get('Content-Type') ?? '').toLowerCase().startsWith('application/json')) return badRequest();

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return badRequest();
  }
  if (!body || typeof body !== 'object' || !('data' in body)) return badRequest();

  let auth: { uid: string; token: Awaited<ReturnType<typeof verifyIdToken>>; rawToken: string } | undefined;
  const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.get('Authorization') ?? '');
  if (bearer) {
    try {
      const token = await verifyIdToken(bearer[1], verify);
      auth = { uid: token.uid, token, rawToken: bearer[1] };
    } catch (error) {
      if (!(error instanceof AuthError)) throw error;
      console.warn(`${name}: rejected ID token: ${error.message}`);
      return fail(new HttpsError('unauthenticated', 'Unauthenticated'));
    }
  }

  // Node-style lowercase headers, with the client IP taken from Cloudflare (not the caller)
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => { headers[key] = value; });
  const ip = request.headers.get('CF-Connecting-IP') ?? undefined;
  delete headers['x-forwarded-for'];
  if (ip) headers['x-forwarded-for'] = ip;

  try {
    const result = await fn.run({
      data: decodeData((body as { data: unknown }).data),
      auth,
      rawRequest: { headers, ip },
      acceptsStreaming: false,
    });
    return jsonResponse({ result: result === undefined ? null : result }, 200, cors);
  } catch (error) {
    if (isHttpsError(error)) return fail(error);
    console.error(`${name}: unhandled error`, error);
    return fail(new HttpsError('internal', 'INTERNAL'));
  }
};
