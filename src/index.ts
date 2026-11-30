import { Hono } from "hono";
import {
  createBearerMiddleware,
  createCors,
  createMcpRouter,
  createOAuthServer,
  createRateLimit,
  DEFAULT_CLAUDE_ORIGINS,
  escapeHtml,
  OAUTH_PUBLIC_PATHS,
  timingSafeEqual,
} from "@bashco/mcp-toolkit";
import { SCOPES, getTokens, saveTokens } from "./auth.js";
import { dispatchToolCall, toolDefinitions } from "./tools.js";
import type { Env, XeroTokenData } from "./types.js";

const SERVER_NAME = "xero-mcp";
const SERVER_VERSION = "2.3.0";
const SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26"] as const;
const DEFAULT_PROTOCOL_VERSION: (typeof SUPPORTED_PROTOCOL_VERSIONS)[number] = "2024-11-05";

const ALLOWED_REDIRECT_HOSTS = new Set([
  "claude.ai",
  "api.claude.ai",
  "claude.com",
  "api.claude.com",
  // Native-app OAuth callbacks (RFC 8252) for CLI clients like Claude Code
  // Desktop and Hermes Agent. Localhost is only reachable from the same
  // machine, so tokens cannot be intercepted by remote attackers.
  "localhost",
  "127.0.0.1",
]);

const PUBLIC_PATHS = new Set<string>([
  ...OAUTH_PUBLIC_PATHS,
  "/oauth/start",
  "/callback",
]);

const app = new Hono<{ Bindings: Env }>();

app.use("*", createCors({ allowedOrigins: DEFAULT_CLAUDE_ORIGINS }));
app.use(
  "*",
  createBearerMiddleware({
    kv: (env) => (env as Env).OAUTH_KV,
    publicPaths: PUBLIC_PATHS,
    realm: SERVER_NAME,
  }),
);

const oauth = createOAuthServer<Env>({
  serverName: SERVER_NAME,
  serverDescription:
    "Claude is requesting access to your Xero accounting data. Enter the operator-only approval code to continue.",
  logo: "🧾",
  approvalCodeName: "MCP_APPROVAL_CODE",
  kv: (env) => env.OAUTH_KV,
  approvalCodeSecret: (env) => env.MCP_APPROVAL_CODE,
  allowedRedirectHosts: ALLOWED_REDIRECT_HOSTS,
  // https for cloud clients (claude.ai); http for loopback (localhost / 127.0.0.1) per RFC 8252.
  allowedRedirectSchemes: new Set(["https:", "http:"]),
  // Clients renew their own logins with a refresh token lasting 90 days from
  // last use.
  refreshTokens: {},
  // 8 hours rather than the 1 hour default: fewer renewals, so fewer KV writes.
  accessTokenTtlSeconds: 8 * 60 * 60,
  rateLimiters: {
    approve: createRateLimit<Env>({
      binding: (env) => env.RATE_LIMIT_APPROVE,
      bucketName: "approve",
    }),
    token: createRateLimit<Env>({
      binding: (env) => env.RATE_LIMIT_TOKEN,
      bucketName: "token",
    }),
    register: createRateLimit<Env>({
      binding: (env) => env.RATE_LIMIT_REGISTER,
      bucketName: "register",
    }),
  },
});

const mcp = createMcpRouter<Env>({
  serverName: SERVER_NAME,
  serverVersion: SERVER_VERSION,
  protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
  defaultProtocolVersion: DEFAULT_PROTOCOL_VERSION,
  toolDefinitions,
  dispatch: async (env, _ctx, name, args) => dispatchToolCall(env, name, args),
  rateLimiter: createRateLimit<Env>({
    binding: (env) => env.RATE_LIMIT_MCP,
    bucketName: "mcp",
  }),
});

// ── Xero upstream OAuth setup (operator-facing) ───────────────────────────────

const oauthStartRateLimit = createRateLimit<Env>({
  binding: (env) => env.RATE_LIMIT_OAUTH_START,
  bucketName: "oauth_start",
});

// /callback is in PUBLIC_PATHS, so the bearer middleware does not run on it. The state
// cookie below is a CSRF defence for the legitimate browser flow, not an access gate —
// a caller sets its own cookie and passes that check trivially. Without a limiter,
// anyone could loop this endpoint and make the worker hammer Xero's identity endpoint
// with the app's real client credentials, risking upstream throttling of the app.
const callbackRateLimit = createRateLimit<Env>({
  binding: (env) => env.RATE_LIMIT_CALLBACK,
  bucketName: "callback",
});

app.get("/oauth/start", (c) => c.html(oauthStartForm()));

app.post("/oauth/start", oauthStartRateLimit, async (c) => {
  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.text("Bad request", 400);
  }
  const secret = (form.get("secret") as string | null) ?? "";
  if (!secret || !(await timingSafeEqual(secret, c.env.MCP_APPROVAL_CODE ?? ""))) {
    return c.html(oauthStartForm(true), 401);
  }
  const state = crypto.randomUUID();
  const params = new URLSearchParams({
    response_type: "code",
    client_id: c.env.XERO_CLIENT_ID,
    redirect_uri: `${c.env.WORKER_URL}/callback`,
    scope: SCOPES,
    state,
  });
  const authUrl = `https://login.xero.com/identity/connect/authorize?${params}`;
  return new Response(null, {
    status: 302,
    headers: {
      Location: authUrl,
      "Set-Cookie": `xero_state=${state}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=300`,
    },
  });
});

app.get("/callback", callbackRateLimit, async (c) => {
  const url = new URL(c.req.url);
  const code = url.searchParams.get("code");
  const returnedState = url.searchParams.get("state");
  const errorParam = url.searchParams.get("error");
  if (errorParam) return c.text(`Xero OAuth error: ${escapeHtml(errorParam)}`, 400);
  if (!code) return c.text("Missing authorisation code", 400);

  const cookieHeader = c.req.header("Cookie") ?? "";
  const stateCookie = cookieHeader
    .split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith("xero_state="))
    ?.split("=")
    .slice(1)
    .join("=");
  if (!stateCookie || stateCookie !== returnedState) {
    return c.text("Invalid state parameter — possible CSRF attack. Please try again.", 400);
  }

  const tokenResp = await fetch("https://identity.xero.com/connect/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: `${c.env.WORKER_URL}/callback`,
      client_id: c.env.XERO_CLIENT_ID,
      client_secret: c.env.XERO_CLIENT_SECRET,
    }),
  });
  if (!tokenResp.ok) return c.text("Token exchange failed. Please try again.", 500);
  const tokenData = (await tokenResp.json()) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
  };

  const connectionsResp = await fetch("https://api.xero.com/connections", {
    headers: { Authorization: `Bearer ${tokenData.access_token}` },
  });
  if (!connectionsResp.ok) return c.text("Failed to fetch Xero tenant connections", 500);
  const connections = (await connectionsResp.json()) as Array<{
    tenantId: string;
    tenantName: string;
    tenantType: string;
  }>;
  const org = connections.find((x) => x.tenantType === "ORGANISATION") ?? connections[0];
  if (!org) return c.text("No Xero organisation found on this account.", 400);

  const tokens: XeroTokenData = {
    access_token: tokenData.access_token,
    refresh_token: tokenData.refresh_token,
    expires_at: Date.now() + tokenData.expires_in * 1000,
    tenant_id: org.tenantId,
  };
  await saveTokens(c.env, tokens);

  return new Response(
    `<!DOCTYPE html>
<html><head><title>Connected</title></head>
<body style="font-family:sans-serif;padding:2rem;max-width:500px;margin:auto">
  <h2>Xero connected successfully</h2>
  <p>Organisation: <strong>${escapeHtml(org.tenantName)}</strong></p>
  <p>Your Xero MCP server is ready. You can close this window and start using it in Claude.</p>
</body></html>`,
    {
      headers: {
        "Content-Type": "text/html",
        "Set-Cookie": "xero_state=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      },
    },
  );
});

app.get("/oauth/status", async (c) => {
  // Bearer middleware has already validated the per-client token.
  const tokens = await getTokens(c.env);
  if (!tokens) {
    return c.json({
      authenticated: false,
      message:
        "Not connected. Visit /oauth/start to authorise Xero (paste MCP_APPROVAL_CODE when asked).",
    });
  }
  const now = Date.now();
  const expired = now >= tokens.expires_at;
  const minutesRemaining = Math.round((tokens.expires_at - now) / 60000);
  return c.json({
    authenticated: true,
    expired,
    expires_at: new Date(tokens.expires_at).toISOString(),
    minutes_remaining: expired ? 0 : minutesRemaining,
  });
});

app.route("/", oauth.routes);
app.route("/", mcp);

export default app;

// ── /oauth/start form ─────────────────────────────────────────────────────────

function oauthStartForm(error = false): string {
  const errorBanner = error
    ? `<div class="error">Incorrect approval code — please try again.</div>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Connect Xero</title>
  <style>
    *,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
    body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#0f0f0f;color:#e5e5e5;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:1rem}
    .card{background:#1a1a1a;border:1px solid #2a2a2a;border-radius:14px;padding:2.5rem 2rem;max-width:400px;width:100%}
    .logo{font-size:2.25rem;margin-bottom:1.25rem}
    h1{font-size:1.3rem;font-weight:650;color:#fff;margin-bottom:0.5rem}
    p{font-size:0.9rem;color:#888;line-height:1.55;margin-bottom:1.75rem}
    .error{font-size:0.875rem;color:#fca5a5;background:#3f1f1f;border:1px solid #7f1d1d;border-radius:8px;padding:0.625rem 0.875rem;margin-bottom:1.25rem}
    label{display:block;font-size:0.8125rem;font-weight:600;color:#aaa;margin-bottom:0.375rem}
    input[type="password"]{width:100%;padding:0.625rem 0.875rem;background:#111;border:1.5px solid #333;border-radius:8px;color:#fff;font-size:0.9375rem;outline:none}
    input[type="password"]:focus{border-color:#13B5EA}
    button{width:100%;margin-top:1.125rem;padding:0.75rem;background:#13B5EA;color:#fff;border:none;border-radius:8px;font-size:0.9375rem;font-weight:600;cursor:pointer}
    button:hover{background:#0fa3d4}
    code{font-size:0.78rem;background:#222;border-radius:4px;padding:0.1em 0.35em}
  </style>
</head>
<body>
  <div class="card">
    <div class="logo">🧾</div>
    <h1>Connect Xero</h1>
    <p>Enter your <code>MCP_APPROVAL_CODE</code> to start the Xero authorisation flow. This is the operator-only secret set via <code>wrangler secret put</code> — it is NOT used as a runtime bearer.</p>
    ${errorBanner}
    <form method="POST" action="/oauth/start" autocomplete="off">
      <label for="secret">Approval code</label>
      <input type="password" id="secret" name="secret" autocomplete="one-time-code" required autofocus>
      <button type="submit">Connect to Xero →</button>
    </form>
  </div>
</body>
</html>`;
}
