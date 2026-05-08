export interface Env {
  OAUTH_KV: KVNamespace;
  XERO_OAUTH_KV: KVNamespace;
  XERO_CLIENT_ID: string;
  XERO_CLIENT_SECRET: string;
  WORKER_URL: string;
  MCP_SECRET: string;
}

export interface TokenData {
  access_token: string;
  refresh_token: string;
  expires_at: number; // Unix ms
  tenant_id: string;
}
