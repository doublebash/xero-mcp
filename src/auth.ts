import type { Env, TokenData } from './types';

const TOKENS_KEY = 'xero_tokens';

// ── Token encryption (AES-256-GCM) ────────────────────────────────────────────
// Tokens are encrypted at rest in KV so a KV namespace compromise does not
// expose live Xero credentials. The key is derived from MCP_SECRET via HKDF.
//
// ⚠️  If MCP_SECRET changes, stored tokens cannot be decrypted and the user
//     must re-authenticate via /oauth/start?secret=<new_secret>.

async function deriveKey(secret: string): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    'HKDF',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new TextEncoder().encode('xero-mcp-v1'),
      info: new TextEncoder().encode('token-storage'),
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptData(plaintext: string, secret: string): Promise<string> {
  const key = await deriveKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(plaintext)
  );
  const combined = new Uint8Array(iv.length + ciphertext.byteLength);
  combined.set(iv);
  combined.set(new Uint8Array(ciphertext), iv.length);
  // Use loop instead of spread to avoid call-stack limits on larger payloads
  let binary = '';
  for (let i = 0; i < combined.length; i++) binary += String.fromCharCode(combined[i]!);
  return btoa(binary);
}

async function decryptData(encrypted: string, secret: string): Promise<string> {
  const key = await deriveKey(secret);
  const combined = Uint8Array.from(atob(encrypted), c => c.charCodeAt(0));
  const iv = combined.slice(0, 12);
  const ciphertext = combined.slice(12);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    key,
    ciphertext
  );
  return new TextDecoder().decode(decrypted);
}

// ── Scopes ─────────────────────────────────────────────────────────────────────

export const SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'accounting.invoices',
  'accounting.payments',
  'accounting.banktransactions',
  'accounting.contacts',
  'accounting.settings',
  'accounting.reports.profitandloss.read',
  'accounting.reports.balancesheet.read',
].join(' ');

// ── Token storage ──────────────────────────────────────────────────────────────

export async function getTokens(env: Env): Promise<TokenData | null> {
  const raw = await env.OAUTH_KV.get(TOKENS_KEY);
  if (!raw) return null;
  try {
    const decrypted = await decryptData(raw, env.MCP_SECRET);
    return JSON.parse(decrypted) as TokenData;
  } catch {
    // Decryption failed — likely plaintext tokens from before this fix,
    // or MCP_SECRET was rotated. Clear them so the user re-authenticates cleanly.
    await env.OAUTH_KV.delete(TOKENS_KEY).catch(() => {});
    return null;
  }
}

export async function saveTokens(env: Env, tokens: TokenData): Promise<void> {
  const encrypted = await encryptData(JSON.stringify(tokens), env.MCP_SECRET);
  await env.OAUTH_KV.put(TOKENS_KEY, encrypted);
}

// ── Access token helpers ───────────────────────────────────────────────────────

export async function getValidAccessToken(env: Env): Promise<string> {
  const tokens = await getTokens(env);
  if (!tokens) {
    throw new Error('Not authenticated. Visit /oauth/start?secret=YOUR_MCP_SECRET to reconnect Xero.');
  }
  if (Date.now() >= tokens.expires_at - REFRESH_SKEW_MS) {
    return refreshAccessToken(env, tokens);
  }
  return tokens.access_token;
}

export async function getTenantId(env: Env): Promise<string> {
  const tokens = await getTokens(env);
  if (!tokens) throw new Error('Not authenticated.');
  return tokens.tenant_id;
}

// ── Refresh single-flight mutex ────────────────────────────────────────────────
// Why:
//   Two callers (e.g. an MCP tool invocation + a sibling Worker cron) detecting
//   an expired access_token at the same instant would both POST to Xero's
//   /connect/token endpoint. Xero invalidates the older refresh_token on the
//   second successful refresh, leaving one caller with an unusable token pair
//   and forcing a manual re-OAuth via /oauth/start.
//
// What:
//   A KV-backed advisory lock at `xero_tokens:refresh_lock`. The lock value is
//   a unique per-acquisition UUID so only the holder can release it. A TTL
//   provides automatic recovery if the holder dies mid-refresh.
//
// Who releases:
//   The acquiring caller releases in `finally` after the refresh completes
//   (success or HTTP error). On crash, the KV TTL releases it.
//
// last-write-wins caveat:
//   Cloudflare Workers KV `put` is last-write-wins; there is no native CAS.
//   We approximate CAS with: get → if absent, put → re-get → verify the value
//   is still ours. If two callers race, both may put, but only one value
//   "sticks" on re-read. The losing caller backs off and re-checks tokens —
//   often the winning caller has already refreshed by the time the loser wakes.
//
// TTL note:
//   Cloudflare KV enforces a minimum `expirationTtl` of 60 seconds, so we use
//   60s rather than a tighter bound. A real refresh (one HTTPS round-trip plus
//   two KV ops) completes in well under 5s, so 60s is a generous safety margin.

const REFRESH_LOCK_KEY = 'xero_tokens:refresh_lock';
const REFRESH_LOCK_TTL_S = 60;
const REFRESH_LOCK_BACKOFF_MS = 200;
const REFRESH_LOCK_MAX_ATTEMPTS = 25; // 25 × 200ms ≈ 5s ceiling on contention wait
const REFRESH_SKEW_MS = 5 * 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function tryAcquireRefreshLock(env: Env, ourToken: string): Promise<boolean> {
  // KV has no native CAS, so emulate it: only put when absent, then re-read
  // and confirm our value won the race.
  const existing = await env.OAUTH_KV.get(REFRESH_LOCK_KEY);
  if (existing) return false;
  await env.OAUTH_KV.put(REFRESH_LOCK_KEY, ourToken, { expirationTtl: REFRESH_LOCK_TTL_S });
  const verify = await env.OAUTH_KV.get(REFRESH_LOCK_KEY);
  return verify === ourToken;
}

async function releaseRefreshLock(env: Env, ourToken: string): Promise<void> {
  // Only delete if the lock still belongs to us — otherwise we'd be stomping
  // on a successor that already grabbed the lock after our TTL expired.
  const current = await env.OAUTH_KV.get(REFRESH_LOCK_KEY);
  if (current === ourToken) {
    await env.OAUTH_KV.delete(REFRESH_LOCK_KEY).catch(() => {});
  }
}

// ── Token refresh ──────────────────────────────────────────────────────────────

async function refreshAccessToken(env: Env, tokens: TokenData): Promise<string> {
  const lockToken = crypto.randomUUID();

  for (let attempt = 0; attempt < REFRESH_LOCK_MAX_ATTEMPTS; attempt++) {
    // Cheap fast-path: another caller may have already refreshed while we
    // were dispatched. Skip Xero entirely if the stored token is now fresh.
    const current = await getTokens(env);
    if (current && Date.now() < current.expires_at - REFRESH_SKEW_MS) {
      return current.access_token;
    }
    const candidate = current ?? tokens;

    if (await tryAcquireRefreshLock(env, lockToken)) {
      try {
        // Re-check after acquiring — between our pre-check and acquisition a
        // previous holder may have just released after a successful refresh.
        const latest = await getTokens(env);
        if (latest && Date.now() < latest.expires_at - REFRESH_SKEW_MS) {
          return latest.access_token;
        }
        return await performTokenRefresh(env, latest ?? candidate);
      } finally {
        await releaseRefreshLock(env, lockToken);
      }
    }

    // Lost the race — sleep and re-check on next loop iteration.
    await sleep(REFRESH_LOCK_BACKOFF_MS);
  }

  throw new Error(
    `Xero token refresh contention: another caller held the refresh lock for ` +
    `longer than ${(REFRESH_LOCK_MAX_ATTEMPTS * REFRESH_LOCK_BACKOFF_MS) / 1000}s. ` +
    `Try again in a moment.`
  );
}

async function performTokenRefresh(env: Env, tokens: TokenData): Promise<string> {
  const response = await fetch('https://identity.xero.com/connect/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: env.XERO_CLIENT_ID,
      client_secret: env.XERO_CLIENT_SECRET,
    }),
  });

  if (!response.ok) {
    // Don't include raw Xero response body — it may contain diagnostic details.
    throw new Error(
      `Xero token refresh failed (HTTP ${response.status}). ` +
      `Visit /oauth/start?secret=YOUR_MCP_SECRET to re-authenticate.`
    );
  }

  const data = await response.json() as {
    access_token: string;
    refresh_token?: string;
    expires_in: number;
  };

  const updated: TokenData = {
    access_token: data.access_token,
    refresh_token: data.refresh_token ?? tokens.refresh_token,
    expires_at: Date.now() + data.expires_in * 1000,
    tenant_id: tokens.tenant_id,
  };

  await saveTokens(env, updated);
  return updated.access_token;
}
