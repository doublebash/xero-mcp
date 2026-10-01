import { ToolError, createUpstreamClient } from "@bashco/mcp-toolkit";
import { getAuthContext } from "./auth.js";
import type { Env } from "./types.js";

const XERO_API_BASE = "https://api.xero.com/api.xro/2.0";

export interface XeroWriteOptions {
  /**
   * Sent as Xero's `Idempotency-Key` header. The toolkit's upstream client retries PUT
   * on timeouts and 5xx, and a model may re-call a tool after a timeout of its own —
   * either way Xero replays the original response instead of recording a second payment.
   */
  idempotencyKey?: string;
}

async function requireAuth(env: Env): Promise<{ accessToken: string; tenantId: string }> {
  const auth = await getAuthContext(env);
  if (!auth) {
    throw new ToolError({
      userMessage: "Xero is not connected. Visit /oauth/start to authorise.",
      internalMessage: "xeroRequest: no tokens stored",
      status: 401,
    });
  }
  return auth;
}

/**
 * Parses Xero validation envelopes into a friendlier userMessage where possible.
 * Returns the original error untouched when the body isn't a recognisable envelope.
 */
function friendlyXeroError(e: unknown): unknown {
  if (!(e instanceof ToolError) || typeof e.internalMessage !== "string") return e;
  // We only reach Xero with a token in hand, so a 401 here almost always means the
  // token lacks the scope for this endpoint (e.g. a scope added after the last
  // /oauth/start), not that the connection is down. Say so instead of "unauthorized".
  if (e.status === 401) {
    return new ToolError({
      userMessage:
        "Xero refused this request (401). The connection most likely lacks the permission (scope) this endpoint needs. Run get_connection_info to see which scopes are missing, then re-authorise at /oauth/start.",
      internalMessage: e.internalMessage,
      status: 401,
    });
  }
  const m = e.internalMessage.match(/Xero \d+: (\{[\s\S]*\})/);
  if (!m || !m[1]) return e;
  let parsed: {
    Message?: string;
    Elements?: Array<{ ValidationErrors?: Array<{ Message?: string }> }>;
  };
  try {
    parsed = JSON.parse(m[1]);
  } catch {
    return e;
  }
  const validationMessages = parsed.Elements?.flatMap(
    (el) => el.ValidationErrors?.map((ve) => ve.Message ?? "") ?? [],
  ).filter(Boolean);
  if (validationMessages && validationMessages.length > 0) {
    return new ToolError({
      userMessage: `Xero validation error: ${validationMessages.join("; ")}`,
      internalMessage: e.internalMessage,
      ...(e.status !== undefined ? { status: e.status } : {}),
    });
  }
  if (parsed.Message) {
    return new ToolError({
      userMessage: `Xero error: ${parsed.Message}`,
      internalMessage: e.internalMessage,
      ...(e.status !== undefined ? { status: e.status } : {}),
    });
  }
  return e;
}

async function xeroRequest(
  method: "GET" | "POST" | "PUT",
  path: string,
  env: Env,
  body?: unknown,
  queryParams?: Record<string, string>,
  headers?: Record<string, string>,
): Promise<unknown> {
  const auth = await requireAuth(env);

  const client = createUpstreamClient({
    upstreamName: "Xero",
    baseUrl: XERO_API_BASE,
    buildHeaders: async () => ({
      Authorization: `Bearer ${auth.accessToken}`,
      "xero-tenant-id": auth.tenantId,
      Accept: "application/json",
    }),
  });

  try {
    return await client.fetch({
      method,
      path: path.startsWith("/") ? path : `/${path}`,
      ...(queryParams !== undefined ? { query: queryParams } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(headers !== undefined ? { headers } : {}),
    });
  } catch (e) {
    throw friendlyXeroError(e);
  }
}

function writeHeaders(options?: XeroWriteOptions): Record<string, string> | undefined {
  return options?.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : undefined;
}

export async function xeroGet(
  path: string,
  env: Env,
  queryParams?: Record<string, string>,
  headers?: Record<string, string>,
): Promise<unknown> {
  return xeroRequest("GET", path, env, undefined, queryParams, headers);
}

export async function xeroPost(
  path: string,
  env: Env,
  body: unknown,
  options?: XeroWriteOptions,
): Promise<unknown> {
  return xeroRequest("POST", path, env, body, undefined, writeHeaders(options));
}

export async function xeroPut(
  path: string,
  env: Env,
  body: unknown,
  options?: XeroWriteOptions,
): Promise<unknown> {
  return xeroRequest("PUT", path, env, body, undefined, writeHeaders(options));
}

/**
 * Uploads raw file bytes (Xero's Attachments endpoints take the file as the request
 * body, not JSON). Bypasses the toolkit client because it serialises every non-string
 * body with JSON.stringify, which would turn an ArrayBuffer into "{}". Single attempt —
 * an attachment PUT is cheap for the caller to repeat and not worth a retry loop here.
 */
export async function xeroPutBinary(
  path: string,
  env: Env,
  bytes: ArrayBuffer,
  contentType: string,
): Promise<unknown> {
  const auth = await requireAuth(env);
  let response: Response;
  try {
    response = await fetch(`${XERO_API_BASE}${path.startsWith("/") ? path : `/${path}`}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        "xero-tenant-id": auth.tenantId,
        Accept: "application/json",
        "Content-Type": contentType,
      },
      body: bytes,
      signal: AbortSignal.timeout(30_000),
    });
  } catch (cause) {
    throw new ToolError({
      userMessage: "Xero unreachable while uploading the attachment",
      internalMessage: `Xero PUT ${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
      status: 504,
      upstreamName: "Xero",
    });
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw friendlyXeroError(
      ToolError.upstream("Xero", response.status, "attachment upload failed", detail.slice(0, 2000)),
    );
  }
  const ct = response.headers.get("Content-Type") ?? "";
  return ct.includes("application/json") ? response.json() : undefined;
}
