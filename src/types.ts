import type { CloudflareRateLimiter } from "@bashco/mcp-toolkit";

export interface Env {
  OAUTH_KV: KVNamespace;
  XERO_OAUTH_KV: KVNamespace;
  XERO_CLIENT_ID: string;
  XERO_CLIENT_SECRET: string;
  WORKER_URL: string;
  /**
   * Operator-only approval code. Gates `/approve` and `/oauth/start`.
   * NEVER returned to clients. NEVER used as a runtime bearer.
   */
  MCP_APPROVAL_CODE: string;

  RATE_LIMIT_APPROVE: CloudflareRateLimiter;
  RATE_LIMIT_TOKEN: CloudflareRateLimiter;
  RATE_LIMIT_REGISTER: CloudflareRateLimiter;
  RATE_LIMIT_MCP: CloudflareRateLimiter;
  RATE_LIMIT_OAUTH_START: CloudflareRateLimiter;
}

/** Xero token shape stored encrypted at rest. The toolkit's TokenData passes through extras. */
export interface XeroTokenData {
  access_token: string;
  refresh_token: string;
  expires_at: number; // Unix ms
  tenant_id: string;
}
