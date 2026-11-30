# Xero MCP Server

A **Model Context Protocol** server bridging Claude to **Xero accounting**, deployed on **Cloudflare Workers**.

Fork this repo, deploy to your own Cloudflare account, point Claude.ai at your worker, and Claude can read and write your Xero data through natural language — invoices, contacts, bank transactions, payments, P&L, balance sheet.

Built on [`@bashco/mcp-toolkit`](https://github.com/doublebash/mcp-toolkit) — OAuth, per-client bearer tokens, rate limiting, structured logging, and typed tool dispatch are all handled by the shared library.

## What Claude gets

- **Reading**: list/get contacts, invoices, accounts; list bank transactions (filter by account, date range, reconciled state, type, contact), payments, credit notes, overpayments, tax rates, tracking categories; P&L, balance sheet, bank summary, aged receivables/payables; `get_connection_info` shows which Xero scopes the connection actually holds
- **Writing**: create/update contact, create/update invoice, email invoice, create payment, create bank transaction, attach a file (receipt/PDF) to a transaction, invoice, credit note or contact
- Every tool carries MCP annotations (`readOnlyHint`, `destructiveHint`, …) so clients can run reads without asking and confirm writes
- Create tools send an `Idempotency-Key`, so a retried call doesn't record a second payment or transaction

### About reconciliation

Xero's public API can't read unreconciled bank-feed statement lines or perform the reconcile action. Xero has said it won't add either. What Claude *can* do is prepare the match: record the payment or spend/receive money transaction with the feed line's exact amount and date. Xero's Reconcile screen then suggests it, and you click **OK**.
- All operations are scoped to the Xero tenant you authorise during initial OAuth setup

## How auth works

Two layers:

1. **Claude.ai ↔ your worker** — standard MCP OAuth 2.0 + PKCE flow. Each Claude client gets a unique bearer token; your `MCP_APPROVAL_CODE` is what *you* paste at `/authorize` to sign that client in, and the login then [renews itself](#login-renewal).
2. **Your worker ↔ Xero** — proxied OAuth. You authorise Xero *once* by visiting `/oauth/start` on your deployed worker; tokens are stored encrypted at rest in Cloudflare KV. Refresh is automatic.

### Login renewal

This covers the first layer, between a client such as Claude and your worker.

- **Access token:** lasts 8 hours. A client that supports the OAuth `refresh_token` grant replaces it at `/token` without asking for the approval code again.
- **Refresh token:** lasts 90 days from last use. Each renewal issues a new one and restarts the 90 days.

A client that supports renewal needs the approval code again only if its login goes unused for 90 days, the approval code changes, or a renewal is refused. A client without renewal support must sign in every 8 hours.

Logins created before version 2.3.0 cannot renew. Each needs one new sign-in; until then it keeps working until it expires, up to 30 days from sign-in. The Xero sign-in at `/oauth/start` does not need to be repeated.

Changing `MCP_APPROVAL_CODE` stops earlier logins from renewing, but access tokens already issued work until they expire. To cut access immediately, see [Ending a login](https://github.com/doublebash/mcp-toolkit#ending-a-login).

## Setup — deploy your own copy

### Prerequisites

- A [Cloudflare account](https://dash.cloudflare.com/sign-up) (free plan works)
- [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/install-and-update/) installed and logged in (`wrangler login`)
- Node.js 22+
- A [Xero developer account](https://developer.xero.com) and an app registered with OAuth 2.0

### 1. Fork and clone

```bash
git clone https://github.com/<your-username>/xero-mcp
cd xero-mcp
npm install
```

### 2. Create two KV namespaces

This worker uses two — one for per-client OAuth state (`OAUTH_KV`), one for your encrypted upstream Xero tokens (`XERO_OAUTH_KV`). Run both:

```bash
wrangler kv:namespace create OAUTH_KV
wrangler kv:namespace create XERO_OAUTH_KV
```

Each prints an `id`. Edit `wrangler.jsonc` and replace the two existing `"id": "..."` values under `kv_namespaces` with the ids wrangler just printed.

### 3. Register a Xero app

1. Go to [developer.xero.com → My Apps → New app](https://developer.xero.com/myapps/)
2. App type: **Web app**
3. Company URL: anything (e.g. your GitHub repo URL)
4. **Redirect URI**: you'll come back and fix this after Step 5. For now use `http://localhost:8787/oauth/callback`
5. Save → record the **Client ID** and **Client Secret** (in 1Password)
6. **Required Xero scopes** (set on the app, not via UI — see Xero docs): `openid`, `profile`, `email`, `offline_access`, `accounting.invoices`, `accounting.payments`, `accounting.banktransactions`, `accounting.contacts`, `accounting.settings`, `accounting.attachments`, `accounting.reports.profitandloss.read`, `accounting.reports.balancesheet.read`, `accounting.reports.banksummary.read` (the worker requests these at `/oauth/start` — see `SCOPES` in `src/auth.ts`)

### 4. Set secrets

Generate a fresh approval code (this is what *you* paste at `/authorize` to mint a Claude bearer — never returned to clients):

```bash
openssl rand -base64 32
```

Store it in a password manager, then push all three secrets to Cloudflare:

```bash
wrangler secret put MCP_APPROVAL_CODE      # paste the value from above
wrangler secret put XERO_CLIENT_ID         # from Xero developer portal
wrangler secret put XERO_CLIENT_SECRET     # from Xero developer portal
```

| Secret               | Purpose |
|---|---|
| `MCP_APPROVAL_CODE`  | Code you paste at `/authorize` to sign a Claude client in. Also used as the encryption secret for upstream Xero tokens at rest — rotating it invalidates stored tokens, forces clean Xero re-auth and stops [login renewal](#login-renewal) for earlier logins. |
| `XERO_CLIENT_ID`     | Your Xero app's Client ID. |
| `XERO_CLIENT_SECRET` | Your Xero app's Client Secret. |

### 5. First deploy (to learn your worker URL)

```bash
npm run deploy
```

Wrangler prints your worker URL — something like `https://xero-mcp.<your-account>.workers.dev`. Save it.

### 6. Update `WORKER_URL` and Xero redirect URI

Two updates needed:

**a) Edit `wrangler.jsonc`** — under `"vars"`, replace the existing `WORKER_URL` value with the URL from Step 5. This is used by the worker to advertise OAuth metadata and enforce redirect-URI matching.

**b) In Xero developer portal**, update the app's **Redirect URI** from the placeholder to `<your-worker-url>/oauth/callback`. Without this, Xero will reject the OAuth flow.

Then redeploy to push the updated `WORKER_URL`:

```bash
npm run deploy
```

### 7. Connect Xero (one time)

In your browser, visit `<your-worker-url>/oauth/start`. You'll be prompted to paste `MCP_APPROVAL_CODE`. After confirming, you're redirected to Xero to sign in and pick a tenant. After authorising, your encrypted upstream tokens land in `XERO_OAUTH_KV`. Refresh happens automatically thereafter.

### 8. Connect Claude.ai

1. In Claude.ai, go to **Settings → Integrations → Add MCP server**
2. Server URL: `<your-worker-url>/mcp`
3. Claude.ai redirects you to your worker's `/authorize` page
4. Paste your `MCP_APPROVAL_CODE` and confirm
5. You're connected — Claude now has the Xero tools available

## Local development

```bash
wrangler dev
```

The worker runs at `http://localhost:8787`. You'll need `.dev.vars` (gitignored) with the same secrets above for local testing.

## Endpoints

- `GET /.well-known/oauth-authorization-server` — OAuth metadata (public)
- `GET /.well-known/oauth-protected-resource` — Resource metadata (public)
- `GET /authorize` — Approval-code paste page (public)
- `POST /approve` — Approval-code submission (rate-limited)
- `POST /token` — OAuth token exchange and renewal (rate-limited)
- `POST /register` — Dynamic client registration per RFC 7591 (rate-limited)
- `GET /oauth/start` — Begin Xero OAuth flow (operator-only, gated by MCP_APPROVAL_CODE)
- `GET /oauth/callback` — Xero OAuth redirect target
- `POST /mcp` — JSON-RPC tool dispatch (bearer-protected, rate-limited)

## Stack

- Cloudflare Workers (compatibility_date `2025-04-28`, `nodejs_compat`)
- TypeScript (strict)
- [Hono](https://hono.dev) v4
- [Zod](https://zod.dev) v4
- [`@bashco/mcp-toolkit`](https://github.com/doublebash/mcp-toolkit) — shared OAuth/crypto/rate-limit/dispatch plumbing

## Continuous deployment

`.github/workflows/deploy.yml` runs `wrangler deploy` on every push to `main`. To enable on your fork, set two repository secrets:

- `CLOUDFLARE_API_TOKEN` — create at [dash.cloudflare.com/profile/api-tokens](https://dash.cloudflare.com/profile/api-tokens) (use the "Edit Cloudflare Workers" template)
- `CLOUDFLARE_ACCOUNT_ID` — find at the bottom-right of your Cloudflare dashboard

## Contributing

Issues and PRs welcome at [github.com/doublebash/xero-mcp](https://github.com/doublebash/xero-mcp).

For changes to the underlying OAuth/crypto/rate-limit code, the toolkit lives at [github.com/doublebash/mcp-toolkit](https://github.com/doublebash/mcp-toolkit) — file issues there.

## Security

Found a vulnerability? Please **don't** open a public issue. Open a [private security advisory](https://github.com/doublebash/xero-mcp/security/advisories/new) on GitHub.

## License

[MIT](./LICENSE) — Copyright (c) 2026 Bashar Basheer.
