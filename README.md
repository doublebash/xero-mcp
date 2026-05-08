# Xero MCP Server

Custom MCP (Model Context Protocol) server connecting Claude to Xero accounting, hosted on Cloudflare Workers with OAuth 2.0.

**Worker URL:** https://xero-mcp.bashar-basheer.workers.dev

## What this does

Gives Claude direct access to Xero for invoicing, contacts, bank transactions, payments, and reporting (P&L, balance sheet) — controlled through natural language in Claude.

## Stack

- Cloudflare Workers
- TypeScript
- Wrangler
- Xero OAuth 2.0 (tokens stored in Cloudflare KV)

## Local development

```bash
npm install
wrangler dev
```

## Deployment

```bash
wrangler deploy
```

## Secrets

Secrets are managed via `wrangler secret put` and are not stored in this repo. See `wrangler.jsonc` for required bindings (KV namespaces, vars).
