// Shared security primitives.
// MCP_SECRET is also returned as the bearer token from /token (see oauth2.ts),
// so EVERY comparison against it must be constant-time — a timing leak in any
// one endpoint compromises the bearer used on /mcp.

import type { Env } from './types';

// ── Constant-time comparison ──────────────────────────────────────────────────
// HMAC-based: signs both inputs with the same zero key and compares the two
// fixed-length signatures byte-by-byte. Any timing differential collapses to
// a constant cost regardless of where the strings differ. Async because
// crypto.subtle.sign returns a Promise.

export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(32),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const [sigA, sigB] = await Promise.all([
    crypto.subtle.sign('HMAC', key, encoder.encode(a)),
    crypto.subtle.sign('HMAC', key, encoder.encode(b)),
  ]);
  const bytesA = new Uint8Array(sigA);
  const bytesB = new Uint8Array(sigB);
  if (bytesA.length !== bytesB.length) return false;
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) diff |= bytesA[i]! ^ bytesB[i]!;
  return diff === 0;
}

// ── KV-backed per-IP rate limiting ────────────────────────────────────────────
// Used to brute-force-protect the secret-entry endpoints (/oauth/start,
// /approve). MCP_SECRET is high-entropy (openssl rand -hex 32) so rate limit
// is hygiene rather than the primary defence — but it caps log spam and
// blocks DoS on the form endpoints.

const DEFAULT_LIMIT = 10;
const DEFAULT_WINDOW_SEC = 900; // 15 minutes

export interface RateLimitResult {
  allowed: boolean;
  attempts: number;
  /** True if this request is being blocked because the limit was already hit. */
  blocked: boolean;
}

export async function checkRateLimit(
  env: Env,
  bucket: string,
  request: Request,
  limit = DEFAULT_LIMIT
): Promise<RateLimitResult> {
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  const key = `ratelimit:${bucket}:${ip}`;
  const attempts = parseInt((await env.OAUTH_KV.get(key)) ?? '0');
  if (attempts >= limit) {
    return { allowed: false, attempts, blocked: true };
  }
  return { allowed: true, attempts, blocked: false };
}

export async function recordFailure(
  env: Env,
  bucket: string,
  request: Request,
  attempts: number,
  windowSec = DEFAULT_WINDOW_SEC
): Promise<void> {
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  const key = `ratelimit:${bucket}:${ip}`;
  await env.OAUTH_KV.put(key, String(attempts + 1), { expirationTtl: windowSec });
}

export async function clearAttempts(
  env: Env,
  bucket: string,
  request: Request
): Promise<void> {
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  const key = `ratelimit:${bucket}:${ip}`;
  await env.OAUTH_KV.delete(key).catch(() => {});
}

// ── UUID validation ───────────────────────────────────────────────────────────
// Xero IDs (ContactID, InvoiceID, PaymentID, AccountID, BankTransactionID)
// are all RFC 4122 UUIDs. Validate format before any URL or where-clause
// interpolation to prevent path traversal / query injection (defense in depth
// — single-tenant context limits exploitability but the cost of validation is zero).

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function safeUuid(input: unknown, fieldName: string): string {
  const s = String(input ?? '').trim();
  if (!UUID_REGEX.test(s)) {
    throw new Error(`Invalid ${fieldName}: must be a UUID (e.g. 01fe24f3-92e5-40f7-9167-85aece8f0b7d).`);
  }
  return s;
}

// Optional variant — returns undefined if input is undefined/null/empty,
// throws if it's present but malformed. For optional path/query params.
export function safeUuidOptional(input: unknown, fieldName: string): string | undefined {
  if (input === undefined || input === null || input === '') return undefined;
  return safeUuid(input, fieldName);
}
