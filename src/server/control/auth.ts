/**
 * 操作面的**身份与会话** —— 只给写路径用，读路径沿用原来那套 Bearer/回环鉴权。
 *
 * 为什么不是把 GET 鉴权也一起改掉：看板与 API 的鉴权口径是既成契约（配了
 * `server.apiKeyEnv` 就必须带 Bearer），改它会让既有脚本与监控一起 401。这里只
 * 在它之上加一层「谁在操作」：登录换会话 cookie + CSRF，写操作落到具体用户名，
 * 审计才有归属。
 *
 * 两条不混的先例：
 * 1. **token 只存环境变量名**（配置里是 `tokenEnv`）。配了却读不到值直接启动失败，
 *    与 `server.apiKeyEnv` 同一条纪律：空 token 被当成「不用鉴权」是这类闸最典型
 *    的静默失效。
 * 2. **会话只在内存里**。重启掉登录态是刻意的：没有持久化就把「泄露的会话」寿命
 *    限制在进程周期内；12 小时 TTL 只是内存里再收一次。
 */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { HarnessConfig, ServerRole } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { isLoopback, sameKey } from '../http.js';

export type Capability =
  | 'read'
  | 'label'
  | 'case-edit'
  | 'asset-edit'
  | 'job'
  | 'approve'
  | 'audit';

/** 角色能力表。逐动作而不是纯层级：审批不该因为「能跑任务」就顺带拥有 */
const CAPS: Readonly<Record<ServerRole, ReadonlySet<Capability>>> = {
  viewer: new Set<Capability>(['read']),
  annotator: new Set<Capability>(['read', 'label', 'case-edit']),
  operator: new Set<Capability>(['read', 'label', 'case-edit', 'asset-edit', 'job', 'audit']),
  approver: new Set<Capability>([
    'read',
    'label',
    'case-edit',
    'asset-edit',
    'job',
    'approve',
    'audit',
  ]),
};

export function hasCapability(role: ServerRole, cap: Capability): boolean {
  return CAPS[role].has(cap);
}

export type AuthVia = 'session' | 'bearer' | 'loopback';

export interface Identity {
  readonly name: string;
  readonly role: ServerRole;
  readonly via: AuthVia;
}

export interface Session {
  readonly sid: string;
  readonly csrf: string;
  readonly user: string;
  readonly role: ServerRole;
  readonly expiresAt: number;
}

interface Account {
  readonly name: string;
  readonly role: ServerRole;
  readonly token: string;
  readonly legacy: boolean;
}

export const SESSION_COOKIE = 'harness_session';
export const CSRF_HEADER = 'x-csrf-token';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export interface Auth {
  readonly enabled: boolean;
  /** 从请求解析身份；未通过鉴权返回 null */
  identify(req: IncomingMessage): Identity | null;
  /** 校验 CSRF：会话 cookie 必须带匹配的 header；Bearer / 回环是显式凭据，不要求 */
  csrfOk(req: IncomingMessage, who: Identity): boolean;
  require(req: IncomingMessage, cap: Capability): Identity;
  login(token: string): { session: Session; identity: Identity };
  logout(req: IncomingMessage): boolean;
  session(req: IncomingMessage): Session | undefined;
  /** 给 /api/auth/session 用：当前请求的身份（可为空） */
  peek(req: IncomingMessage): Identity | null;
}

export function createAuth(config: HarnessConfig, apiKeyEnv?: string): Auth {
  const accounts: Account[] = [];
  for (const u of config.serverUsers ?? []) {
    const token = process.env[u.tokenEnv]?.trim() ?? '';
    if (token === '') {
      throw new HarnessError(
        'config.invalid',
        `配置了 server.users 里的用户 "${u.name}"，但环境变量 ${u.tokenEnv} 是空的 —— ` +
          '空 token 会被当成「不用鉴权」，这里直接拒绝启动',
      );
    }
    accounts.push({ name: u.name, role: u.role, token, legacy: false });
  }
  const legacyKey = legacyApiKey(config, apiKeyEnv);
  if (legacyKey !== undefined) {
    accounts.push({ name: 'legacy', role: 'approver', token: legacyKey, legacy: true });
  }

  const sessions = new Map<string, Session>();
  const enabled = accounts.length > 0;

  function prune(): void {
    const now = Date.now();
    for (const [sid, s] of sessions) {
      if (s.expiresAt <= now) sessions.delete(sid);
    }
  }

  function fromToken(raw: string): Account | undefined {
    const token = raw.trim();
    if (token === '') return undefined;
    // 逐条定长比较；不提前 return，避免按长度泄漏命中位置
    let hit: Account | undefined;
    for (const a of accounts) {
      if (sameKey(token, a.token)) hit = a;
    }
    return hit;
  }

  function sessionOf(req: IncomingMessage): Session | undefined {
    prune();
    const sid = cookieOf(req, SESSION_COOKIE);
    if (sid === undefined) return undefined;
    const s = sessions.get(sid);
    if (s === undefined || s.expiresAt <= Date.now()) return undefined;
    return s;
  }

  function identify(req: IncomingMessage): Identity | null {
    if (!enabled) {
      return isLoopback(req.socket.remoteAddress)
        ? { name: 'local', role: 'approver', via: 'loopback' }
        : null;
    }
    const header = req.headers.authorization;
    if (typeof header === 'string') {
      const m = /^Bearer[ \t]+(.+)$/i.exec(header.trim());
      const acct = m === null ? undefined : fromToken(m[1] ?? '');
      if (acct !== undefined) return { name: acct.name, role: acct.role, via: 'bearer' };
      return null; // 给了错的 Bearer，不要回落去认 cookie
    }
    const s = sessionOf(req);
    if (s !== undefined) return { name: s.user, role: s.role, via: 'session' };
    return null;
  }

  function require(req: IncomingMessage, cap: Capability): Identity {
    const who = identify(req);
    if (who === null) {
      throw new HarnessError(
        'control.unauthorized',
        '需要登录（POST /api/auth/login 换取会话）或带 Bearer token',
      );
    }
    if (!hasCapability(who.role, cap)) {
      throw new HarnessError(
        'control.forbidden',
        `用户 ${who.name}（${who.role}）没有 ${cap} 权限`,
      );
    }
    return who;
  }

  function csrfOk(req: IncomingMessage, who: Identity): boolean {
    if (who.via !== 'session') return true;
    const s = sessionOf(req);
    if (s === undefined) return false;
    const given = req.headers[CSRF_HEADER];
    return typeof given === 'string' && sameKey(given.trim(), s.csrf);
  }

  return {
    enabled,
    identify,
    csrfOk,
    require,
    session(req) {
      return sessionOf(req);
    },
    peek(req) {
      return identify(req);
    },
    login(token: string) {
      const acct = fromToken(token);
      if (acct === undefined) {
        throw new HarnessError('control.unauthorized', 'token 不对');
      }
      const session: Session = {
        sid: randomBytes(24).toString('base64url'),
        csrf: randomBytes(18).toString('base64url'),
        user: acct.name,
        role: acct.role,
        expiresAt: Date.now() + SESSION_TTL_MS,
      };
      prune();
      sessions.set(session.sid, session);
      return {
        session,
        identity: { name: acct.name, role: acct.role, via: 'session' },
      };
    },
    logout(req: IncomingMessage): boolean {
      const sid = cookieOf(req, SESSION_COOKIE);
      if (sid === undefined) return false;
      return sessions.delete(sid);
    },
  };
}

/** 旧单 key（`server.apiKeyEnv`）：兼容成 `legacy` 用户，角色 approver（旧部署只有它一个管理员） */
function legacyApiKey(config: HarnessConfig, override?: string): string | undefined {
  const envName = override ?? config.serverApiKeyEnv;
  if (envName === undefined) return undefined;
  const key = process.env[envName]?.trim() ?? '';
  if (key === '') {
    throw new HarnessError(
      'config.invalid',
      `配置了 server.apiKeyEnv="${envName}" 但该环境变量是空的 —— ` +
        '空 key 会被当成「不用鉴权」，所以这里直接拒绝启动',
    );
  }
  return key;
}

export function cookieOf(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (typeof raw !== 'string' || raw === '') return undefined;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return part.slice(eq + 1).trim();
    }
  }
  return undefined;
}

export function sessionCookie(sid: string, maxAgeSec: number): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(sid)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}`;
}

export function clearCookie(): string {
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
}
