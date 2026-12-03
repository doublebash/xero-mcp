import { createProxiedOAuthStore, type ProxiedOAuthStore } from "@bashco/mcp-toolkit";
import type { Env, XeroTokenData } from "./types.js";

const TOKENS_KEY = "xero_tokens";
const ENCRYPTION_NAMESPACE = "xero-mcp-v2";

/**
 * How early we consider an access token due for refresh.
 *
 * Deliberately one minute LARGER than the toolkit's own 5-minute skew. `getAuthContext`
 * uses this to decide whether it can skip the store's `getValidAccessToken()` round trip;
 * erring larger means we only ever hand back a token the toolkit would also consider
 * fresh. If the toolkit's default ever changes, the worst case here is one extra KV read,
 * never a stale token.
 */
const REFRESH_SKEW_MS = 6 * 60 * 1000;

export const SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "accounting.invoices",
  "accounting.payments",
  "accounting.banktransactions",
  "accounting.contacts",
  "accounting.settings",
  "accounting.reports.profitandloss.read",
  "accounting.reports.balancesheet.read",
  "accounting.reports.banksummary.read",
  "accounting.attachments",
].join(" ");

/**
 * Reads the claims out of a Xero access token (a JWT) without verifying it — the token
 * came from our own encrypted store, and this is only used to report which scopes Xero
 * actually granted. Returns null for anything that isn't a decodable JWT.
 */
export function decodeAccessTokenClaims(
  accessToken: string,
): { scopes: string[]; expiresAt: string | null } | null {
  const payload = accessToken.split(".")[1];
  if (!payload) return null;
  try {
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    const claims = JSON.parse(json) as { scope?: unknown; exp?: unknown };
    const scopes = Array.isArray(claims.scope)
      ? claims.scope.filter((s): s is string => typeof s === "string")
      : typeof claims.scope === "string"
        ? claims.scope.split(" ").filter(Boolean)
        : [];
    const expiresAt =
      typeof claims.exp === "number" ? new Date(claims.exp * 1000).toISOString() : null;
    return { scopes, expiresAt };
  } catch {
    return null;
  }
}

function makeStore(env: Env): ProxiedOAuthStore {
  return createProxiedOAuthStore({
    kv: env.OAUTH_KV,
    tokensKey: TOKENS_KEY,
    // The encryption key derives from the operator's approval code — never from a runtime bearer.
    // Rotating MCP_APPROVAL_CODE invalidates stored tokens and forces a clean re-auth.
    encryptionSecret: env.MCP_APPROVAL_CODE,
    encryptionNamespace: ENCRYPTION_NAMESPACE,
    refreshEndpoint: "https://identity.xero.com/connect/token",
    upstreamName: "Xero",
    // Xero accepts the previous refresh token for 30 minutes after rotating it, so a
    // refresh without the lock is safe. Failing instead left every call stuck on an
    // orphaned KV lock until its 60s TTL ran out.
    onLockTimeout: "refresh",
    refreshBody: (refreshToken) => ({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: env.XERO_CLIENT_ID,
      client_secret: env.XERO_CLIENT_SECRET,
    }),
    revokeUpstream: async (refreshToken) => {
      // RFC 7009 — best-effort revoke at Xero's identity endpoint so rotating
      // MCP_APPROVAL_CODE actually contains blast radius (vs. v1 where the
      // refresh token was orphaned in Xero indefinitely).
      await fetch("https://identity.xero.com/connect/revocation", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          token: refreshToken,
          client_id: env.XERO_CLIENT_ID,
          client_secret: env.XERO_CLIENT_SECRET,
        }),
      });
    },
  });
}

export async function getTokens(env: Env): Promise<XeroTokenData | null> {
  const raw = await makeStore(env).getTokens();
  if (!raw) return null;
  return raw as unknown as XeroTokenData;
}

export async function saveTokens(env: Env, tokens: XeroTokenData): Promise<void> {
  await makeStore(env).saveTokens(tokens as unknown as Parameters<ProxiedOAuthStore["saveTokens"]>[0]);
}

export async function getValidAccessToken(env: Env): Promise<string> {
  try {
    return await makeStore(env).getValidAccessToken();
  } catch {
    throw new Error("Not authenticated. Visit /oauth/start to reconnect Xero.");
  }
}

/**
 * Single-read accessor for the two things every Xero call needs: a usable access token
 * and the tenant ID.
 *
 * Previously `xeroRequest` called `getTokens()` (for the tenant) and then
 * `getValidAccessToken()` (for the token), and since the store caches nothing that was
 * two KV reads plus two AES-GCM decrypts on every single tool call. On the common path
 * — token still fresh — this does one of each. The refresh path still delegates to the
 * store so the KV-backed single-flight refresh lock is preserved.
 */
export async function getAuthContext(
  env: Env,
): Promise<{ accessToken: string; tenantId: string } | null> {
  const store = makeStore(env);
  const tokens = (await store.getTokens()) as XeroTokenData | null;
  if (!tokens) return null;

  if (Date.now() < tokens.expires_at - REFRESH_SKEW_MS) {
    return { accessToken: tokens.access_token, tenantId: tokens.tenant_id };
  }

  // Due for refresh — hand off to the store so the refresh lock applies.
  const accessToken = await store.getValidAccessToken();
  return { accessToken, tenantId: tokens.tenant_id };
}

export async function getTenantId(env: Env): Promise<string> {
  const tokens = await getTokens(env);
  if (!tokens) throw new Error("Not authenticated.");
  return tokens.tenant_id;
}

export async function clearTokens(env: Env): Promise<void> {
  await makeStore(env).clearTokens();
}
