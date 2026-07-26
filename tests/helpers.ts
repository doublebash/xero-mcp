import type { Env } from "../src/types.js";

/** Rate limiter stub. `allow: false` simulates an exhausted budget. */
export function stubLimiter(allow = true): { limit: (i: { key: string }) => Promise<{ success: boolean }> } {
  return { limit: async () => ({ success: allow }) };
}

/** A limiter that throws, to prove the fail-open path. */
export function throwingLimiter(): { limit: (i: { key: string }) => Promise<{ success: boolean }> } {
  return {
    limit: async () => {
      throw new Error("limiter unavailable");
    },
  };
}

export function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    OAUTH_KV: {} as KVNamespace,
    XERO_OAUTH_KV: {} as KVNamespace,
    XERO_CLIENT_ID: "test-client-id",
    XERO_CLIENT_SECRET: "test-client-secret",
    WORKER_URL: "https://xero-mcp.test.workers.dev",
    MCP_APPROVAL_CODE: "test-approval-code",
    RATE_LIMIT_APPROVE: stubLimiter(),
    RATE_LIMIT_TOKEN: stubLimiter(),
    RATE_LIMIT_REGISTER: stubLimiter(),
    RATE_LIMIT_MCP: stubLimiter(),
    RATE_LIMIT_OAUTH_START: stubLimiter(),
    RATE_LIMIT_CALLBACK: stubLimiter(),
    RATE_LIMIT_WRITE: stubLimiter(),
    ...overrides,
  } as Env;
}

/** Builds a Xero-style "/Date(...)/" string for a given ISO date. */
export function xeroDate(iso: string): string {
  return `/Date(${Date.parse(`${iso}T00:00:00Z`)}+0000)/`;
}
