/**
 * `server.users` 与 `server` 段解析（从 `config/index.ts` 拆出，遵守单文件 ≤400 行守卫）。
 */
import { HarnessError } from '../errors.js';
import { type Fail, objectAt, onlyKeys } from '../util/shape.js';
import { envNameOf, readNumber, readString } from './fields.js';

const fail: Fail = (message, cause) => {
  throw new HarnessError('config.invalid', message, cause);
};

/** 操作面角色。能力映射在 `server/control/auth.ts`（viewer < annotator < operator < approver 之外还按动作细分） */
export type ServerRole = 'viewer' | 'annotator' | 'operator' | 'approver';

/**
 * 一个操作面用户：名字进审计，角色决定能做什么，token 只存环境变量名。
 *
 * 配置里写 `tokenEnv` 而不是 token 本身，与 `endpoint.apiKeyEnv` 同一条纪律：
 * `harness.config.json` 会被提交，密钥不进配置文件。
 */
export interface ServerUser {
  readonly name: string;
  readonly role: ServerRole;
  readonly tokenEnv: string;
}

const SERVER_DEFAULTS = { maxQueue: 8 } as const;

/**
 * `server` 段：HTTP 面的两道闸。
 *
 * 都是**上线前才需要**的东西（本地回环跑不需要），所以缺席必须落到安全的缺省：
 * 不给 `apiKeyEnv` 就只服务回环地址；不给 `maxQueue` 就是 8。反过来（默认放行、
 * 默认无限排队）是那种平时看不出来、被扫到才发现的设计。
 */
export function readServer(v: unknown): {
  serverApiKeyEnv: string | undefined;
  serverMaxQueue: number;
  serverUsers: readonly ServerUser[];
} {
  if (v === undefined) {
    return {
      serverApiKeyEnv: undefined,
      serverMaxQueue: SERVER_DEFAULTS.maxQueue,
      serverUsers: [],
    };
  }
  const o = objectAt(v, '配置字段 "server"', fail);
  onlyKeys(o, '配置字段 "server"', ['apiKeyEnv', 'maxQueue', 'users'], fail);

  const raw = readString(o.apiKeyEnv, 'server.apiKeyEnv');
  const envName = raw === undefined ? undefined : envNameOf(raw, 'server.apiKeyEnv');

  const maxQueue = readNumber(o.maxQueue, 'server.maxQueue') ?? SERVER_DEFAULTS.maxQueue;
  if (!Number.isInteger(maxQueue) || maxQueue <= 0) {
    throw new HarnessError(
      'config.invalid',
      `配置字段 "server.maxQueue" 必须为正整数（收到 ${String(o.maxQueue)}）—— 0 会让所有请求都被拒`,
    );
  }
  const users = readServerUsers(o.users);
  return { serverApiKeyEnv: envName, serverMaxQueue: maxQueue, serverUsers: users };
}

const SERVER_ROLES: readonly ServerRole[] = ['viewer', 'annotator', 'operator', 'approver'];

/** `server.users`: 一个名字 + 一个角色 + 一个装 token 的环境变量名 */
function readServerUsers(v: unknown): readonly ServerUser[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) fail('配置字段 "server.users" 必须是数组');
  const out: ServerUser[] = [];
  const names = new Set<string>();
  for (const [i, item] of v.entries()) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      fail(`配置字段 "server.users[${i}]" 必须是对象 { name, role, tokenEnv }`);
    }
    const o = item as Record<string, unknown>;
    onlyKeys(o, `配置字段 "server.users[${i}]"`, ['name', 'role', 'tokenEnv'], fail);
    const name = readString(o.name, `server.users[${i}].name`);
    if (name === undefined || name.trim() === '') {
      fail(`配置字段 "server.users[${i}].name" 不能为空`);
    }
    if (names.has(name)) fail(`配置字段 "server.users" 里名字重复："${name}"`);
    names.add(name);
    const role = readString(o.role, `server.users[${i}].role`);
    if (role === undefined || !SERVER_ROLES.includes(role as ServerRole)) {
      fail(
        `配置字段 "server.users[${i}].role" 只能是 ${SERVER_ROLES.join(' / ')}（收到 "${String(o.role)}"）`,
      );
    }
    const rawEnv = readString(o.tokenEnv, `server.users[${i}].tokenEnv`);
    if (rawEnv === undefined) fail(`配置字段 "server.users[${i}].tokenEnv" 不能为空`);
    const tokenEnv = envNameOf(rawEnv, `server.users[${i}].tokenEnv`);
    out.push({ name, role: role as ServerRole, tokenEnv });
  }
  return out;
}
