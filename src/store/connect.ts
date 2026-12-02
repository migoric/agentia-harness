import { assertPgClient, type PgClient } from '@migor/agentia-pg';
import type { HarnessConfig } from '../config/index.js';
import { HarnessError } from '../errors.js';
import { MIGRATIONS, SCHEMA_VERSION } from './schema.js';
import { splitStatements } from './sql-split.js';
import { workspaceKey } from './types.js';

/**
 * 连库、建表、以及"要不要用库"的判断。
 *
 * 分两种连接形态，这不是细节而是正确性问题：
 *
 * - **读**用连接池（`Pool`）。看板请求并发、无状态，池化是常态。
 * - **写/迁移**用**单连接**，因为 `BEGIN…COMMIT` 必须落在同一条连接上。用池跑事务
 *   得到的是一个"看起来有事务、其实每条语句各在各的连接上"的假事务 —— 它不报错，
 *   只在并发时慢慢丢数据。所以 `sync` / `migrate` 的入参是单连接，不是池。
 *
 * `pg` 驱动是**可选 peer**：不用库的部署不该被迫装一个 1MB 的驱动。缺了它给一条
 * 可执行的提示，而不是 `Cannot find module`。
 */

interface PgPoolLike {
  query(text: string, params?: readonly unknown[]): Promise<{ rows: readonly unknown[] }>;
  end(): Promise<void>;
}

interface PgClientLike extends PgPoolLike {
  connect(): Promise<void>;
}

interface PgModule {
  Pool: new (cfg: Record<string, unknown>) => PgPoolLike;
  Client: new (cfg: Record<string, unknown>) => PgClientLike;
}

async function loadPg(): Promise<PgModule> {
  try {
    const mod = (await import('pg')) as unknown as PgModule & { default?: PgModule };
    // `pg` 是 CJS：ESM 动态 import 拿到的是 `{default: module, ...named}`。
    // 两种形状都接受，免得"换成别的驱动/别的 loader"时这里静默变成 undefined。
    const m = mod.default ?? mod;
    if (typeof m.Pool !== 'function') throw new Error('pg 模块里没有 Pool');
    return m;
  } catch (e) {
    throw new HarnessError(
      'store.no_driver',
      '配了数据库但没装驱动。装一个即可：npm i pg\n' +
        '（harness 把 pg 放在可选 peer 里：不用数据库的部署不该被迫背一个驱动）',
      e,
    );
  }
}

/**
 * 打开一个连接池（读路径）。
 *
 * `application_name` 不是装饰：NAS 上的 PG 出现"连接数满了"时，`pg_stat_activity`
 * 里能一眼看出是 harness 还是别的服务。
 *
 * 建完立刻 ping 一次。`Pool` 是**惰性**的：不 ping 的话"库连不上"要等第一个页面
 * 请求才暴露，那时服务已经起来了、每页都 500 —— 比启动失败难排查得多。"连不上就
 * 不降级"这条承诺要有一次真的往返才成立，构造一个对象不算。
 */
export async function openPool(url: string): Promise<{ client: PgClient; close(): Promise<void> }> {
  const pg = await loadPg();
  const pool = new pg.Pool({
    connectionString: url,
    max: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    application_name: 'agentia-harness',
  });
  try {
    await pool.query('select 1');
  } catch (e) {
    await pool.end().catch(() => undefined);
    throw new HarnessError(
      'store.unavailable',
      `连不上读数库 ${redactUrl(url)}：${e instanceof Error ? e.message : String(e)}`,
      e,
    );
  }
  const client = assertPgClient(
    {
      query: async (text: string, params?: unknown[]) =>
        pool.query(text, params as readonly unknown[] | undefined),
    },
    'harness 读数库',
  );
  return { client, close: () => pool.end() };
}

/**
 * 错误消息里用的连接串：**抹掉口令**。
 *
 * 抛出点通常直接进容器日志，而容器日志会被 `docker logs`、编排控制台、排障截图带走。
 * 连接串里的口令是唯一一个"不该出现在日志里"的字段。
 */
function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password !== '') u.password = '***';
    return u.toString();
  } catch {
    return '(连接串不是合法 URL)';
  }
}

/** 打开一个单连接（事务用）。调用方负责 `close()` */
export async function openClient(
  url: string,
): Promise<{ client: PgClient; close(): Promise<void> }> {
  const pg = await loadPg();
  const c = new pg.Client({ connectionString: url, application_name: 'agentia-harness-migrate' });
  await c.connect();
  const client = assertPgClient(
    {
      query: async (text: string, params?: unknown[]) =>
        c.query(text, params as readonly unknown[] | undefined),
    },
    'harness 读数库（迁移连接）',
  );
  return {
    client,
    close: async () => {
      try {
        await c.end();
      } catch {
        // 关闭失败不该盖住上文的真实错误
      }
    },
  };
}

/** PG 的"对象已存在/正在并发建"类竞态码。两个副本同时首启时必然撞上，不是故障 */
const RACE_CODES = new Set(['42P07', '42710', '23505', '40P01']);

function codeOf(e: unknown): string | undefined {
  if (typeof e === 'object' && e !== null && 'code' in e) {
    const c = (e as { code?: unknown }).code;
    return typeof c === 'string' ? c : undefined;
  }
  return undefined;
}

export interface MigrateResult {
  readonly applied: readonly number[];
  readonly current: number;
}

/**
 * 把库升到最新版。幂等，可以在每次启动时无条件调用（容器 entrypoint 就是这么用的）。
 *
 * 先建 `harness_migration` 再读已装版本：迁移 1 里也建它（`if not exists`），两处
 * 重复是刻意的 —— 迁移机制的引导语句不能依赖"迁移 1 已经跑过"。
 */
export async function migrate(
  client: PgClient,
  log: (line: string) => void = () => undefined,
): Promise<MigrateResult> {
  const applied = new Set<number>();
  await withRetry(() =>
    client.query(
      `create table if not exists harness_migration (
         version    integer primary key,
         name       text not null,
         applied_at timestamptz not null default now()
       )`,
    ),
  );
  const existing = await client.query('select version from harness_migration');
  for (const row of existing.rows) {
    const v = (row as { version?: unknown }).version;
    if (typeof v === 'number') applied.add(v);
  }

  const done: number[] = [];
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    log(`迁移 ${m.version} ${m.name} …`);
    // 逐条执行：PGlite 等走 prepared statement 的驱动拒绝一次多条语句
    // （`cannot insert multiple commands into a prepared statement`）。
    // 不包 BEGIN 的理由见 schema.ts 顶部（池上跨语句事务是假的）。
    for (const stmt of splitStatements(m.sql)) {
      await withRetry(() => client.query(stmt));
    }
    await client.query(
      'insert into harness_migration (version, name) values ($1, $2) on conflict (version) do nothing',
      [m.version, m.name],
    );
    done.push(m.version);
  }
  return { applied: done, current: SCHEMA_VERSION };
}

async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      const code = codeOf(e);
      if (code === undefined || !RACE_CODES.has(code) || i === attempts - 1) break;
      await new Promise((r) => setTimeout(r, 80 * (i + 1)));
    }
  }
  throw new HarnessError(
    'store.unavailable',
    `数据库迁移失败${codeOf(last) !== undefined ? `（${codeOf(last)}）` : ''}：${
      last instanceof Error ? last.message : String(last)
    }`,
    last,
  );
}

/**
 * 由配置决定"要不要用库"。
 *
 * 读 `store.url`（配置）→ `DATABASE_URL`（环境）。都没有 = 文件后端，**不是错误**：
 * 单机 CLI 与本地开发是多数场景，库是给"常驻服务 / 容器部署"用的。
 */
export function resolveDbUrl(config: HarnessConfig): string | undefined {
  // 与 `server.apiKeyEnv` 同一条纪律：配置里存的是**环境变量名**，不是连接串。
  // 连接串里有口令，而 harness.config.json 是会被提交进仓库的文件。
  const name = config.storeUrlEnv ?? 'DATABASE_URL';
  const value = process.env[name];
  return value === undefined || value.trim() === '' ? undefined : value;
}

export function storeWorkspace(config: HarnessConfig): string {
  return config.storeWorkspace ?? workspaceKey(config);
}
