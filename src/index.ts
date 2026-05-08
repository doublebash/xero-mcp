import { SCOPES, getTokens, saveTokens } from './auth';
import { handleMCP } from './mcp';
import {
  oauthProtectedResource,
  oauthAuthorizationServer,
  handleAuthorize,
  handleApprove,
  handleToken,
  handleRegister,
} from './oauth2';
import {
  timingSafeEqual,
  checkRateLimit,
  recordFailure,
  clearAttempts,
} from './security';
import type { Env, TokenData } from './types';

// ── CORS ───────────────────────────────────────────────────────────────────────

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Accept, Mcp-Session-Id',
  'Access-Control-Expose-Headers': 'WWW-Authenticate',
};

function withCors(response: Response): Response {
  const newResponse = new Response(response.body, response);
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    newResponse.headers.set(key, value);
  }
  return newResponse;
}

// ── HTML escaping ──────────────────────────────────────────────────────────────

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// ── Router ─────────────────────────────────────────────────────────────────────

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // OAuth 2.0 discovery endpoints
    if (method === 'GET'  && pathname === '/.well-known/oauth-protected-resource')   return withCors(oauthProtectedResource(env));
    if (method === 'GET'  && pathname === '/.well-known/oauth-authorization-server')  return withCors(oauthAuthorizationServer(env));
    if (method === 'GET'  && pathname === '/authorize')                               return withCors(handleAuthorize(request));
    if (method === 'POST' && pathname === '/approve')                                 return withCors(await handleApprove(request, env));
    if (method === 'POST' && pathname === '/token')                                   return withCors(await handleToken(request, env));
    if (method === 'POST' && pathname === '/register')                                return withCors(await handleRegister(request));

    // Xero OAuth (one-time setup — visit /oauth/start in browser)
    if (method === 'GET'  && pathname === '/oauth/start')   return withCors(oauthStartForm());
    if (method === 'POST' && pathname === '/oauth/start')   return withCors(await oauthStart(request, env));
    if (method === 'GET'  && pathname === '/callback')      return withCors(await oauthCallback(request, env));
    if (method === 'GET'  && pathname === '/oauth/status')  return withCors(await oauthStatus(request, env));

    // MCP endpoint
    if (method === 'POST' && pathname === '/mcp') return withCors(await handleMCP(request, env));

    return withCors(new Response('Not found', { status: 404 }));
  },
} satisfies ExportedHandler<Env>;

// ── Xero OAuth: Step 1a — show setup form (GET) ───────────────────────────────
// The secret is submitted via POST body so it never appears in the URL,
// browser history, or server logs.

function oauthStartForm(error = false): Response {
  const errorBanner = error
    ? `<div class="error">Incorrect access code — please try again.</div>`
    : '';

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Connect Xero</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #f0f2f5; min-height: 100vh;
      display: flex; align-items: center; justify-content: center; padding: 1rem;
    }
    .card {
      background: #fff; border-radius: 14px; padding: 2.5rem 2rem;
      max-width: 400px; width: 100%; box-shadow: 0 4px 32px rgba(0,0,0,0.09);
    }
    .logo { font-size: 2.25rem; margin-bottom: 1.25rem; }
    h1 { font-size: 1.3rem; font-weight: 650; color: #111; margin-bottom: 0.5rem; }
    p { font-size: 0.9rem; color: #555; line-height: 1.55; margin-bottom: 1.75rem; }
    .error {
      font-size: 0.875rem; color: #b91c1c; background: #fef2f2;
      border: 1px solid #fecaca; border-radius: 8px;
      padding: 0.625rem 0.875rem; margin-bottom: 1.25rem;
    }
    label { display: block; font-size: 0.8125rem; font-weight: 600; color: #333; margin-bottom: 0.375rem; }
    input[type="password"] {
      width: 100%; padding: 0.625rem 0.875rem;
      border: 1.5px solid #d1d5db; border-radius: 8px;
      font-size: 0.9375rem; outline: none; transition: border-color 0.15s;
    }
    input[type="password"]:focus { border-color: #13B5EA; box-shadow: 0 0 0 3px rgba(19,181,234,0.15); }
    button {
      width: 100%; margin-top: 1.125rem; padding: 0.75rem;
      background: #13B5EA; color: #fff; border: none; border-radius: 8px;
      font-size: 0.9375rem; font-weight: 600; cursor: pointer; transition: background 0.15s;
    }
    button:hover { background: #0fa3d4; }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo">🧾</div>
    <h1>Connect Xero</h1>
    <p>Enter your MCP_SECRET to start the Xero authorisation flow.</p>
    ${errorBanner}
    <form method="POST" action="/oauth/start">
      <label for="secret">Access code</label>
      <input type="password" id="secret" name="secret"
        placeholder="Paste your MCP_SECRET" autocomplete="off" required>
      <button type="submit">Connect to Xero →</button>
    </form>
  </div>
</body>
</html>`;

  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

// ── Xero OAuth: Step 1b — validate secret and redirect to Xero (POST) ────────

async function oauthStart(request: Request, env: Env): Promise<Response> {
  // Rate limit before any compute — caps brute-force on MCP_SECRET.
  const rl = await checkRateLimit(env, 'oauth-start', request);
  if (rl.blocked) {
    return new Response(
      'Too many attempts. Please wait 15 minutes and try again.',
      { status: 429, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }
    );
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return new Response('Bad request', { status: 400 });
  }

  const secret = (form.get('secret') as string | null) ?? '';
  // Constant-time comparison: MCP_SECRET is also returned as the bearer
  // from /token, so any timing leak here compromises the /mcp bearer.
  if (!secret || !(await timingSafeEqual(secret, env.MCP_SECRET))) {
    await recordFailure(env, 'oauth-start', request, rl.attempts);
    return oauthStartForm(true); // Show form again with error banner
  }
  await clearAttempts(env, 'oauth-start', request);

  const state = crypto.randomUUID();

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: env.XERO_CLIENT_ID,
    redirect_uri: `${env.WORKER_URL}/callback`,
    scope: SCOPES,
    state,
  });

  const authUrl = `https://login.xero.com/identity/connect/authorize?${params}`;

  return new Response(null, {
    status: 302,
    headers: {
      Location: authUrl,
      'Set-Cookie': `xero_state=${state}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=300`,
    },
  });
}

// ── Xero OAuth: Step 2 — handle callback ─────────────────────────────────────

async function oauthCallback(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const returnedState = url.searchParams.get('state');
  const errorParam = url.searchParams.get('error');

  if (errorParam) {
    // Don't reflect error_description — it comes from Xero and may contain details.
    return new Response(`Xero OAuth error: ${escapeHtml(errorParam)}`, { status: 400 });
  }

  if (!code) {
    return new Response('Missing authorisation code', { status: 400 });
  }

  // Verify CSRF state from cookie
  const cookieHeader = request.headers.get('Cookie') ?? '';
  const stateCookie = cookieHeader
    .split(';')
    .map(c => c.trim())
    .find(c => c.startsWith('xero_state='))
    ?.split('=').slice(1).join('='); // Fix: handle '=' in value

  if (!stateCookie || stateCookie !== returnedState) {
    return new Response('Invalid state parameter — possible CSRF attack. Please try again.', { status: 400 });
  }

  // Exchange code for tokens
  const tokenResponse = await fetch('https://identity.xero.com/connect/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: `${env.WORKER_URL}/callback`,
      client_id: env.XERO_CLIENT_ID,
      client_secret: env.XERO_CLIENT_SECRET,
    }),
  });

  if (!tokenResponse.ok) {
    return new Response('Token exchange failed. Please try again.', { status: 500 });
  }

  const tokenData = await tokenResponse.json() as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
  };

  // Fetch the tenant (organisation) this token grants access to
  const connectionsResponse = await fetch('https://api.xero.com/connections', {
    headers: { Authorization: `Bearer ${tokenData.access_token}` },
  });

  if (!connectionsResponse.ok) {
    return new Response('Failed to fetch Xero tenant connections', { status: 500 });
  }

  const connections = await connectionsResponse.json() as Array<{
    tenantId: string;
    tenantName: string;
    tenantType: string;
  }>;

  const org = connections.find(c => c.tenantType === 'ORGANISATION') ?? connections[0];
  if (!org) {
    return new Response('No Xero organisation found on this account.', { status: 400 });
  }

  const tokens: TokenData = {
    access_token: tokenData.access_token,
    refresh_token: tokenData.refresh_token,
    expires_at: Date.now() + tokenData.expires_in * 1000,
    tenant_id: org.tenantId,
  };

  await saveTokens(env, tokens);

  // Escape org name to prevent XSS via a malicious Xero organisation name
  return new Response(
    `<!DOCTYPE html>
    <html>
      <head><title>Connected</title></head>
      <body style="font-family:sans-serif;padding:2rem;max-width:500px;margin:auto">
        <h2>Xero connected successfully</h2>
        <p>Organisation: <strong>${escapeHtml(org.tenantName)}</strong></p>
        <p>Your Xero MCP server is ready. You can close this window and start using it in Claude.</p>
      </body>
    </html>`,
    {
      headers: {
        'Content-Type': 'text/html',
        'Set-Cookie': 'xero_state=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0',
      },
    }
  );
}

// ── Xero OAuth: Status check ──────────────────────────────────────────────────
// Requires Bearer token or ?secret= to prevent unauthenticated enumeration.

async function oauthStatus(request: Request, env: Env): Promise<Response> {
  const authHeader = request.headers.get('Authorization');
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;

  // Constant-time comparison — bearer is MCP_SECRET, must not leak via timing.
  const authorised =
    bearerToken !== null && await timingSafeEqual(bearerToken, env.MCP_SECRET);

  if (!authorised) {
    return new Response('Unauthorised', { status: 401 });
  }

  const tokens = await getTokens(env);

  if (!tokens) {
    return Response.json({
      authenticated: false,
      message: 'Not connected. Visit /oauth/start?secret=YOUR_MCP_SECRET to connect Xero.',
    });
  }

  const now = Date.now();
  const expired = now >= tokens.expires_at;
  const minutesRemaining = Math.round((tokens.expires_at - now) / 60000);

  // tenant_id omitted — no need to expose it publicly
  return Response.json({
    authenticated: true,
    expired,
    expires_at: new Date(tokens.expires_at).toISOString(),
    minutes_remaining: expired ? 0 : minutesRemaining,
  });
}
