import { TOOLS, callTool } from './tools';
import type { ToolArgs } from './tools';
import type { Env } from './types';
import { timingSafeEqual } from './security';

// ── JSON-RPC types ─────────────────────────────────────────────────────────────

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

function ok(id: string | number | null | undefined, result: unknown): Response {
  return Response.json({ jsonrpc: '2.0', id: id ?? null, result });
}

function err(id: string | number | null | undefined, code: number, message: string): Response {
  return Response.json({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
}

// 1 MB cap on JSON-RPC bodies — generous for any legitimate tool call,
// blocks slow-loris / oversized-body DoS regardless of CF Worker defaults.
const MAX_MCP_BODY_BYTES = 1024 * 1024;

// ── MCP request handler ────────────────────────────────────────────────────────

export async function handleMCP(request: Request, env: Env): Promise<Response> {
  // Reject oversized bodies before any auth or parsing work.
  const contentLengthHeader = request.headers.get('Content-Length');
  if (contentLengthHeader !== null) {
    const contentLength = parseInt(contentLengthHeader, 10);
    if (Number.isFinite(contentLength) && contentLength > MAX_MCP_BODY_BYTES) {
      return new Response('Payload Too Large', { status: 413 });
    }
  }

  const authHeader = request.headers.get('Authorization');
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const mcpSecret = request.headers.get('X-MCP-Secret');

  const bearerOk = bearerToken !== null && await timingSafeEqual(bearerToken, env.MCP_SECRET);
  const secretOk = mcpSecret !== null && await timingSafeEqual(mcpSecret, env.MCP_SECRET);
  const authenticated = bearerOk || secretOk;

  if (!authenticated) {
    return new Response('Unauthorised', {
      status: 401,
      headers: {
        'WWW-Authenticate':
          `Bearer realm="Xero MCP Server", resource_metadata="${env.WORKER_URL}/.well-known/oauth-protected-resource"`,
      },
    });
  }

  let body: JsonRpcRequest;
  try {
    body = await request.json() as JsonRpcRequest;
  } catch {
    return err(null, -32700, 'Parse error');
  }

  const { id, method, params } = body;

  if (id === undefined && method.startsWith('notifications/')) {
    return new Response(null, { status: 202 });
  }

  try {
    switch (method) {
      case 'ping':
        return ok(id, {});

      case 'initialize': {
        const clientVersion = (params?.protocolVersion as string | undefined) ?? '2025-03-26';
        const negotiated = clientVersion >= '2025-03-26' ? '2025-03-26' : '2024-11-05';
        const initResponse = ok(id, {
          protocolVersion: negotiated,
          capabilities: { tools: {} },
          serverInfo: { name: 'xero-mcp', version: '1.0.0' },
        });
        const sessionId = crypto.randomUUID();
        const r = new Response(initResponse.body, initResponse);
        r.headers.set('Mcp-Session-Id', sessionId);
        return r;
      }

      case 'tools/list':
        return ok(id, { tools: TOOLS });

      case 'tools/call': {
        const toolName = params?.name as string | undefined;
        const toolArgs = (params?.arguments ?? {}) as ToolArgs;

        if (!toolName) {
          return err(id, -32602, 'Missing tool name');
        }

        const result = await callTool(toolName, toolArgs, env);

        return ok(id, {
          content: [{ type: 'text', text: result }],
          isError: false,
        });
      }

      default:
        return err(id, -32601, `Method not found: ${method}`);
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return ok(id, {
      content: [{ type: 'text', text: `Error: ${message}` }],
      isError: true,
    });
  }
}
