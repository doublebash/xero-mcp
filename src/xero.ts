import type { Env } from './types';
import { getValidAccessToken, getTokens } from './auth';

const XERO_API = 'https://api.xero.com/api.xro/2.0';

async function xeroRequest(
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  env: Env,
  body?: unknown,
  queryParams?: Record<string, string>
): Promise<unknown> {
  const [token, tokens] = await Promise.all([
    getValidAccessToken(env),
    getTokens(env),
  ]);
  if (!tokens) throw new Error('Not authenticated');

  const url = new URL(`${XERO_API}${path}`);
  if (queryParams) {
    for (const [key, value] of Object.entries(queryParams)) {
      if (value) url.searchParams.set(key, value);
    }
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'xero-tenant-id': tokens.tenant_id,
    Accept: 'application/json',
  };
  if (body) headers['Content-Type'] = 'application/json';

  const response = await fetch(url.toString(), {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  if (!response.ok) {
    const text = await response.text();
    // Parse Xero validation errors into a readable message
    try {
      const parsed = JSON.parse(text) as {
        Message?: string;
        Elements?: Array<{ ValidationErrors?: Array<{ Message?: string }> }>;
      };
      const validationMessages = parsed.Elements?.flatMap(
        el => el.ValidationErrors?.map(e => e.Message ?? '') ?? []
      ).filter(Boolean);
      if (validationMessages?.length) {
        throw new Error(`Xero validation error: ${validationMessages.join('; ')}`);
      }
      if (parsed.Message) throw new Error(`Xero error: ${parsed.Message}`);
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('Xero')) throw e;
    }
    throw new Error(`Xero API ${response.status}: ${text.slice(0, 200)}`);
  }

  // Some endpoints (e.g. POST /Invoices/{id}/Email) return 204 No Content.
  // Calling response.json() on an empty body throws — guard against that.
  if (response.status === 204 || response.headers.get('content-length') === '0') {
    return null;
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    return null;
  }
  return response.json();
}

export async function xeroGet(
  path: string,
  env: Env,
  queryParams?: Record<string, string>
): Promise<unknown> {
  return xeroRequest('GET', path, env, undefined, queryParams);
}

export async function xeroPost(path: string, env: Env, body: unknown): Promise<unknown> {
  return xeroRequest('POST', path, env, body);
}

export async function xeroPut(path: string, env: Env, body: unknown): Promise<unknown> {
  return xeroRequest('PUT', path, env, body);
}
