/**
 * 操作面调度：鉴权 → CSRF → 路由匹配 → 处理器 → 审计。
 *
 * 顺序是硬要求：
 * 1. **先鉴权、再读 body**（与 `/v1/run` 同一条）：没凭据的连接不该有机会占内存；
 *    登录端点例外，它要读 body 里的 token，但 body 有上限。
 * 2. **写方法先过 CSRF**：cookie 会话是环境凭据，跨站表单能带上；Bearer 是显式
 *    凭据，不要求 CSRF（客户端自己加的 header 不会被浏览器自动附带）。
 * 3. **能力点由路由表声明**（`route.capability`）：调度层不写死路径→角色表。
 * 4. **控制器不碰只读路径**：只匹配 `owner: 'control'`；其余返回 false 交给
 *    web.ts 或 serve.ts。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { HarnessError } from '../../errors.js';
import { readJson } from '../http.js';
import { matchPath, matchRoute, ROUTES } from '../routes.js';
import { recordAudit } from './audit.js';
import { hasCapability, sessionCookie } from './auth.js';
import { handleEditRoute } from './handlers-edits.js';
import { handleOpsRoute } from './handlers-ops.js';
import { handleTraceRoute } from './handlers-traces.js';
import { type ControlRuntime, ok, sendReply } from './runtime.js';

const SESSION_MAX_AGE = 12 * 3600;

export async function handleControlRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: string,
  rt: ControlRuntime,
): Promise<boolean> {
  const parsed = new URL(url, 'http://127.0.0.1');
  const pathname = parsed.pathname;
  const method = req.method ?? 'GET';
  const hit = matchRoute(method, pathname);
  if (hit === null || hit.route.owner !== 'control') {
    const allow = controlMethodsAt(pathname);
    if (allow.length > 0) {
      // 控制面路径 + 方法不对：405 + allow（不要把「接口存在但方法不对」说成 404）
      res.setHeader('allow', allow.join(', '));
      sendReply(res, {
        status: 405,
        json: {
          error: `${method} ${pathname} 不在该路径的允许方法里`,
          code: 'web.method_not_allowed',
        },
        headers: { allow: allow.join(', ') },
      });
      return true;
    }
    return false;
  }
  const route = hit.route;
  if (route.path === '/api/auth/login' && method === 'POST') {
    return login(req, res, rt);
  }
  if (route.path === '/api/auth/session' && method === 'GET') {
    const who = rt.auth.identify(req);
    const session = rt.auth.session(req);
    sendReply(
      res,
      ok({
        authenticated: who !== null,
        authEnabled: rt.auth.enabled,
        user: who === null ? null : { name: who.name, role: who.role },
        via: who?.via ?? null,
        csrf: who?.via === 'session' ? (session?.csrf ?? null) : null,
      }),
    );
    return true;
  }
  const who = rt.auth.identify(req);
  if (who === null) {
    throw new HarnessError(
      'control.unauthorized',
      '需要登录（POST /api/auth/login 换取会话）或带 Bearer token',
    );
  }
  if (route.capability !== undefined && !hasCapability(who.role, route.capability)) {
    throw new HarnessError(
      'control.forbidden',
      `用户 ${who.name}（${who.role}）没有 ${route.capability} 权限`,
    );
  }
  if (method !== 'GET' && !rt.auth.csrfOk(req, who)) {
    throw new HarnessError(
      'control.forbidden',
      '缺少或不对的 x-csrf-token —— 会话写操作必须带登录时返回的 CSRF token',
    );
  }
  const body = method === 'POST' || method === 'PUT' ? await readJson(req, rt.maxBody) : {};
  const call = {
    req,
    res,
    url: parsed,
    body,
    params: decodeParams(hit.params),
    who,
    rt,
  };
  const isEdit = route.path.startsWith('/api/cases') || route.path.startsWith('/api/assets');
  const isTrace = route.path === '/v1/traces' || route.path.startsWith('/api/traces');
  const reply = isEdit
    ? await handleEditRoute(route, call)
    : isTrace
      ? handleTraceRoute(route, call)
      : await handleOpsRoute(route, call);
  sendReply(res, reply);
  return true;
}

function controlMethodsAt(pathname: string): string[] {
  return ROUTES.filter((r) => r.owner === 'control' && matchPath(r.path, pathname) !== null).map(
    (r) => r.method,
  );
}

function decodeParams(params: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

async function login(
  req: IncomingMessage,
  res: ServerResponse,
  rt: ControlRuntime,
): Promise<boolean> {
  const body = await readJson(req, rt.maxBody);
  const token = typeof body.token === 'string' ? body.token : '';
  if (token.trim() === '') {
    throw new HarnessError('control.invalid', '需要 token（POST body: {"token":"..."}）');
  }
  const { session, identity } = rt.auth.login(token);
  recordAudit(rt.config, identity, { action: 'auth.login', target: identity.name });
  sendReply(
    res,
    ok(
      {
        authenticated: true,
        user: { name: identity.name, role: identity.role },
        csrf: session.csrf,
      },
      { 'set-cookie': sessionCookie(session.sid, SESSION_MAX_AGE) },
    ),
  );
  return true;
}
