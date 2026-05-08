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
  const fiveMinutes = 5 * 60 * 1000;
  if (Date.now() >= tokens.expires_at - fiveMinutes) {
    return refreshAccessToken(env, tokens);
  }
  return tokens.access_token;
}

export async function getTenantId(env: Env): Promise<string> {
  const tokens = await getTokens(env);
  if (!tokens) throw new Error('Not authenticated.');
  return tokens.tenant_id;
}

// ── Token refresh ──────────────────────────────────────────────────────────────

async function refreshAccessToken(env: Env, tokens: TokenData): Promise<string> {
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
