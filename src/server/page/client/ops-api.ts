/**
 * 操作面的客户端网络层：登录换会话（cookie 由浏览器自动带）+ CSRF header + 写请求。
 *
 * 读接口仍走 `api()`（Bearer / 回环）；写接口在这里多带 `x-csrf-token`：
 * 会话 cookie 是环境凭据，跨站表单能带上，所以非 GET 必须带 token（服务端强校验）。
 */
import { ApiError, readKey } from './api.js';

let csrfToken: string | null = null;

export function setCsrf(v: string | null): void {
  csrfToken = v;
}

export interface SessionInfo {
  readonly authenticated: boolean;
  readonly authEnabled: boolean;
  readonly user: { readonly name: string; readonly role: string } | null;
  readonly via: string | null;
  readonly csrf: string | null;
}

export interface LineDiff {
  readonly changed: boolean;
  readonly added: number;
  readonly removed: number;
  readonly lines: readonly { readonly op: ' ' | '+' | '-'; readonly text: string }[];
}

export async function fetchSession(): Promise<SessionInfo> {
  const s = await request<SessionInfo>('GET', '/api/auth/session');
  csrfToken = s.csrf;
  return s;
}

export async function loginWithToken(token: string): Promise<void> {
  const r = await request<{ csrf: string }>('POST', '/api/auth/login', { token });
  csrfToken = r.csrf;
}

export async function logoutSession(): Promise<void> {
  await request('POST', '/api/auth/logout', {});
  csrfToken = null;
}

export function writeJson<T>(method: string, path: string, body?: unknown): Promise<T> {
  return request<T>(method, path, body);
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  const key = readKey();
  if (key !== '') headers.authorization = `Bearer ${key}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET' && csrfToken !== null) headers['x-csrf-token'] = csrfToken;
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      cache: 'no-store',
      credentials: 'same-origin',
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (e) {
    throw new ApiError(`网络错误：${e instanceof Error ? e.message : String(e)}`, 0);
  }
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text === '' ? null : JSON.parse(text);
  } catch {
    /* 非 JSON 错误页，原文截断 */
  }
  if (!res.ok) {
    const o = parsed as { error?: unknown; code?: unknown } | null;
    const msg = o && typeof o.error === 'string' ? o.error : text.slice(0, 200);
    if (res.status === 401) csrfToken = null;
    throw new ApiError(`${res.status} · ${msg}`, res.status);
  }
  return parsed as T;
}
