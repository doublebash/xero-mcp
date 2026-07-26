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
  /** Gates /callback, which is public and makes two outbound calls to Xero per hit. */
  RATE_LIMIT_CALLBACK: CloudflareRateLimiter;
  /**
   * Separate, much tighter budget for tools that move money or contact customers.
   * Keeps a runaway model loop from spending the shared 60/min read budget on
   * emailing invoices or recording payments.
   */
  RATE_LIMIT_WRITE: CloudflareRateLimiter;
}

/** Xero token shape stored encrypted at rest. The toolkit's TokenData passes through extras. */
export interface XeroTokenData {
  access_token: string;
  refresh_token: string;
  expires_at: number; // Unix ms
  tenant_id: string;
}
