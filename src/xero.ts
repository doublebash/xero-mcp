import { ToolError, createUpstreamClient } from "@bashco/mcp-toolkit";
import { getTokens, getValidAccessToken } from "./auth.js";
import type { Env } from "./types.js";

const XERO_API_BASE = "https://api.xero.com/api.xro/2.0";

async function xeroRequest(
  method: "GET" | "POST" | "PUT",
  path: string,
  env: Env,
  body?: unknown,
  queryParams?: Record<string, string>,
): Promise<unknown> {
  const tokens = await getTokens(env);
  if (!tokens) {
    throw new ToolError({
      userMessage: "Xero is not connected. Visit /oauth/start to authorise.",
      internalMessage: "xeroRequest: no tokens stored",
      status: 401,
    });
  }
  const token = await getValidAccessToken(env);

  const client = createUpstreamClient({
    upstreamName: "Xero",
    baseUrl: XERO_API_BASE,
    buildHeaders: async () => ({
      Authorization: `Bearer ${token}`,
      "xero-tenant-id": tokens.tenant_id,
      Accept: "application/json",
    }),
  });

  try {
    return await client.fetch({
      method,
      path: path.startsWith("/") ? path : `/${path}`,
      ...(queryParams !== undefined ? { query: queryParams } : {}),
      ...(body !== undefined ? { body } : {}),
    });
  } catch (e) {
    // Parse Xero validation envelopes into a friendlier userMessage where possible.
    if (e instanceof ToolError && typeof e.internalMessage === "string") {
      const m = e.internalMessage.match(/Xero \d+: (\{[\s\S]*\})/);
      if (m && m[1]) {
        try {
          const parsed = JSON.parse(m[1]) as {
            Message?: string;
            Elements?: Array<{ ValidationErrors?: Array<{ Message?: string }> }>;
          };
          const validationMessages = parsed.Elements?.flatMap(
            (el) => el.ValidationErrors?.map((ve) => ve.Message ?? "") ?? [],
          ).filter(Boolean);
          if (validationMessages && validationMessages.length > 0) {
            throw new ToolError({
              userMessage: `Xero validation error: ${validationMessages.join("; ")}`,
              internalMessage: e.internalMessage,
              ...(e.status !== undefined ? { status: e.status } : {}),
            });
          }
          if (parsed.Message) {
            throw new ToolError({
              userMessage: `Xero error: ${parsed.Message}`,
              internalMessage: e.internalMessage,
              ...(e.status !== undefined ? { status: e.status } : {}),
            });
          }
        } catch (parseErr) {
          if (parseErr instanceof ToolError) throw parseErr;
          // otherwise fall through to re-throw original
        }
      }
    }
    throw e;
  }
}

export async function xeroGet(
  path: string,
  env: Env,
  queryParams?: Record<string, string>,
): Promise<unknown> {
  return xeroRequest("GET", path, env, undefined, queryParams);
}

export async function xeroPost(path: string, env: Env, body: unknown): Promise<unknown> {
  return xeroRequest("POST", path, env, body);
}

export async function xeroPut(path: string, env: Env, body: unknown): Promise<unknown> {
  return xeroRequest("PUT", path, env, body);
}
