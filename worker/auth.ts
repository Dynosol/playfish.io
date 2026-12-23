// Google credentials for the Worker:
// - verifyIdToken: checks a Firebase Auth ID token the way firebase-admin does (RS256 signature
//   against Google's securetoken keys, plus aud/iss/exp/iat/sub), so a caller can't forge a uid.
// - serviceAccountTokenSource: OAuth access tokens for a service account, used for Firestore.

const encoder = new TextEncoder();

const base64UrlToBytes = (input: string): Uint8Array<ArrayBuffer> => {
  const base64 = input.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(input.length / 4) * 4, '=');
  return Uint8Array.from(atob(base64), c => c.charCodeAt(0));
};
const base64UrlToJson = (input: string): Record<string, unknown> =>
  JSON.parse(new TextDecoder().decode(base64UrlToBytes(input)));
const bytesToBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const jsonToBase64Url = (value: unknown): string => bytesToBase64Url(encoder.encode(JSON.stringify(value)));

// ---------------------------------------------------------------------------------------------
// ID token verification

export interface DecodedIdToken {
  uid: string;
  sub: string;
  aud: string;
  iss: string;
  iat: number;
  exp: number;
  auth_time: number;
  firebase?: { sign_in_provider?: string; [key: string]: unknown };
  [claim: string]: unknown;
}

export class AuthError extends Error {}

const SECURETOKEN_JWKS = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

interface KeyCache { keys: Map<string, CryptoKey>; expiresAt: number }
let keyCache: KeyCache | null = null;
let keyFetch: Promise<KeyCache> | null = null;

const fetchSigningKeys = async (): Promise<KeyCache> => {
  const response = await fetch(SECURETOKEN_JWKS);
  if (!response.ok) throw new Error(`Failed to fetch Firebase signing keys: HTTP ${response.status}`);
  const { keys } = await response.json() as { keys: Array<JsonWebKey & { kid: string }> };
  const imported = new Map<string, CryptoKey>();
  for (const jwk of keys) {
    imported.set(jwk.kid, await crypto.subtle.importKey(
      'jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'],
    ));
  }
  const maxAge = Number(/max-age=(\d+)/.exec(response.headers.get('cache-control') ?? '')?.[1] ?? 3600);
  return { keys: imported, expiresAt: Date.now() + maxAge * 1000 };
};

const getSigningKey = async (kid: string): Promise<CryptoKey | undefined> => {
  const fresh = keyCache && keyCache.expiresAt > Date.now();
  if (!fresh || !keyCache!.keys.has(kid)) {
    // One fetch at a time per isolate; an unknown kid also refreshes (keys rotate)
    keyFetch ??= fetchSigningKeys().finally(() => { keyFetch = null; });
    keyCache = await keyFetch;
  }
  return keyCache!.keys.get(kid);
};

export interface VerifyOptions {
  projectId: string;
  /** Accept the Auth emulator's unsigned tokens. Never set in production. */
  emulator?: boolean;
  /** For tests: resolve signing keys without fetching Google's */
  getKey?: (kid: string) => Promise<CryptoKey | undefined>;
  now?: number;
}

const CLOCK_SKEW_SECONDS = 300;

export const verifyIdToken = async (token: string, options: VerifyOptions): Promise<DecodedIdToken> => {
  const parts = token.split('.');
  if (parts.length !== 3) throw new AuthError('Malformed ID token');
  const [encodedHeader, encodedPayload, encodedSignature] = parts;

  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = base64UrlToJson(encodedHeader);
    payload = base64UrlToJson(encodedPayload);
  } catch {
    throw new AuthError('Malformed ID token');
  }

  if (!options.emulator) {
    if (header.alg !== 'RS256') throw new AuthError('ID token has an invalid algorithm');
    if (typeof header.kid !== 'string') throw new AuthError('ID token has no key id');
    const key = await (options.getKey ?? getSigningKey)(header.kid);
    if (!key) throw new AuthError('ID token was signed with an unknown key');
    const valid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5', key, base64UrlToBytes(encodedSignature),
      encoder.encode(`${encodedHeader}.${encodedPayload}`),
    );
    if (!valid) throw new AuthError('ID token has an invalid signature');
  }

  const now = Math.floor((options.now ?? Date.now()) / 1000);
  const { projectId } = options;
  if (payload.aud !== projectId) throw new AuthError('ID token has an incorrect audience');
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw new AuthError('ID token has an incorrect issuer');
  if (typeof payload.sub !== 'string' || payload.sub.length === 0 || payload.sub.length > 128) {
    throw new AuthError('ID token has an invalid subject');
  }
  if (typeof payload.exp !== 'number' || payload.exp <= now) throw new AuthError('ID token has expired');
  if (typeof payload.iat !== 'number' || payload.iat > now + CLOCK_SKEW_SECONDS) throw new AuthError('ID token was issued in the future');
  if (typeof payload.auth_time === 'number' && payload.auth_time > now + CLOCK_SKEW_SECONDS) {
    throw new AuthError('ID token has an invalid auth time');
  }

  return { ...payload, uid: payload.sub } as DecodedIdToken;
};

// ---------------------------------------------------------------------------------------------
// Service account access tokens

export interface ServiceAccount {
  client_email: string;
  private_key: string;
  private_key_id?: string;
  project_id?: string;
  token_uri?: string;
}

const importPrivateKey = (pem: string): Promise<CryptoKey> => {
  const base64 = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
  return crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
};

export const serviceAccountTokenSource = (account: ServiceAccount, scope: string): (() => Promise<string>) => {
  let cached: { token: string; expiresAt: number } | null = null;
  let pending: Promise<string> | null = null;
  let keyPromise: Promise<CryptoKey> | null = null;

  const mint = async (): Promise<string> => {
    keyPromise ??= importPrivateKey(account.private_key);
    const key = await keyPromise;
    const iat = Math.floor(Date.now() / 1000);
    const tokenUri = account.token_uri ?? 'https://oauth2.googleapis.com/token';
    const unsigned = `${jsonToBase64Url({ alg: 'RS256', typ: 'JWT', ...(account.private_key_id ? { kid: account.private_key_id } : {}) })}.${
      jsonToBase64Url({ iss: account.client_email, scope, aud: tokenUri, iat, exp: iat + 3600 })}`;
    const signature = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(unsigned)));
    const response = await fetch(tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${unsigned}.${bytesToBase64Url(signature)}`,
      }),
    });
    if (!response.ok) throw new Error(`Service account token exchange failed: HTTP ${response.status} ${await response.text()}`);
    const { access_token, expires_in } = await response.json() as { access_token: string; expires_in: number };
    cached = { token: access_token, expiresAt: Date.now() + (expires_in - 300) * 1000 };
    return access_token;
  };

  return async () => {
    if (cached && cached.expiresAt > Date.now()) return cached.token;
    pending ??= mint().finally(() => { pending = null; });
    return pending;
  };
};
