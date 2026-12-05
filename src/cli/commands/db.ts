import type { PgClient } from '@migor/agentia-pg';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import {
  migrate,
  openClient,
  openPool,
  resolveDbUrl,
  storeWorkspace,
} from '../../store/connect.js';
import { syncWorkspace } from '../../store/ingest.js';
import { PgStore } from '../../store/pg.js';
import { boolFlag, strFlag } from '../args.js';
import type { CliContext } from '../context.js';
import { say, warn } from '../render/output.js';

/**
 * `harness db` —— 读数库的运维入口：状态、迁移、回填、裁剪。
 *
 * 四个子命令的分工是刻意的：
 *
 * - `status` **不迁移**。运维要看的是"现在是什么状态"，而一个会顺手改 schema 的
 *   状态命令，在出故障时是最不该运行的东西。
 * - `migrate` 只改结构，不碰数据。
 * - `sync` 是唯一从盘往库搬数据的动作，幂等，可以放进 cron / entrypoint。
 * - `prune` 会删数据，必须显式给 `--before` 且带 `--yes`。
 *
 * 没配库时四个都返回退出码 2 并说明"要用哪个环境变量"—— 空跑一次然后报"0 条"
 * 会让人以为库是空的，而不是"没连库"。
 */
/**
 * 可注入的连接工厂。
 *
 * 存在的理由只有一个：让这四条子命令能被测。它们全部是"连上真实的库、跑几条 SQL、
 * 按结果组织一句话"——没有注入点时，单元测试只能起一个真 PG，于是这四条在测试里
 * 永远不被执行（覆盖率 16%），而它们恰恰是容器启动链路上的关键一步。
 * 与 `runWatch({ sleep, runRound })` 是同一个手法。
 */
export interface DbDeps {
  openClient(url: string): Promise<{ client: PgClient; close(): Promise<void> }>;
  openPool(url: string): Promise<{ client: PgClient; close(): Promise<void> }>;
  /**
   * 输出槽。测试必须注入缓冲走这里，而不是 monkey-patch `process.stdout.write`：
   * node:test 的 reporter 是异步冲刷结果行的，patch 还生效时冒出来的一行会被
   * 吃进测试缓冲 —— Node 22 恰好能躲过，Node 24 上 7 条结果行只显示 3 条，
   * 失败细节被吞得只剩套件级一句话。注入之后输出与 reporter 各走各的，竞态消失。
   */
  out?: { say(text: string): void; warn(text: string): void } | undefined;
}

const DEFAULT_OUT = { say, warn };
const DEFAULT_DEPS: DbDeps = { openClient, openPool, out: DEFAULT_OUT };

export async function dbCommand(
  ctx: CliContext,
  sub: string | undefined,
  deps: DbDeps = DEFAULT_DEPS,
): Promise<number> {
  const io = deps.out ?? DEFAULT_OUT;
  const url = resolveDbUrl(ctx.config);
  if (url === undefined) {
    const name = ctx.config.storeUrlEnv ?? 'DATABASE_URL';
    io.warn(
      `没有配置读数库：设置环境变量 ${name}（或在配置里写 store.urlEnv 指向别的变量名）。\n` +
        '单机看板不需要库 —— 这条命令是给常驻服务 / 容器部署用的。',
    );
    return 2;
  }
  const workspace = storeWorkspace(ctx.config);
  const target = describeUrl(url);

  switch (sub) {
    case undefined:
    case 'status': {
      const pool = await deps.openPool(url);
      try {
        const store = new PgStore(pool.client, workspace);
        const stats = await store.stats();
        const version = await schemaState(pool.client);
        io.say(
          [
            `库：${target} · 工作区 ${workspace}`,
            `schema：${stats.schemaVersion ?? 0}（代码期望 ${version.expected}）` +
              (version.pending.length > 0 ? ` · 待迁移 ${version.pending.join(',')}` : ' · 已最新'),
            `读数：报告 ${stats.runs} · 轮次 ${stats.cycles} · 账本 ${stats.journal}（生效采纳 ${stats.liveAccepted}）`,
            `占用：${stats.bytes === null ? '未知' : `${(stats.bytes / 1024 / 1024).toFixed(1)} MB`}` +
              (stats.spend === null
                ? ' · 预算窗口：无'
                : ` · 预算窗口：$${stats.spend.usd.toFixed(3)} / ${stats.spend.tokens} token / ${stats.spend.runs} 轮`),
          ].join('\n'),
        );
        return 0;
      } finally {
        await pool.close();
      }
    }
    case 'migrate': {
      const c = await deps.openClient(url);
      try {
        const out = await migrate(c.client, io.say);
        io.say(
          out.applied.length === 0
            ? `已是最新（schema ${out.current}）`
            : `已迁移 ${out.applied.join(',')} → schema ${out.current}`,
        );
        return 0;
      } finally {
        await c.close();
      }
    }
    case 'sync': {
      const c = await deps.openClient(url);
      try {
        const out = await migrate(c.client, io.say);
        if (out.applied.length > 0)
          io.say(`已迁移 ${out.applied.join(',')} → schema ${out.current}`);
        const rep = await syncWorkspace(c.client, ctx.config, io.say);
        io.say(
          [
            `回填完成（工作区 ${rep.workspace}）`,
            `  报告：新增 ${rep.runs.inserted} · 更新 ${rep.runs.updated} · 未变 ${rep.runs.skipped}`,
            `  轮次：新增 ${rep.cycles.inserted} · 更新 ${rep.cycles.updated} · 未变 ${rep.cycles.skipped}`,
            `  账本：新增 ${rep.journal.inserted} · 未变 ${rep.journal.skipped}`,
            `  预算窗口：${rep.spend === 'absent' ? '盘上没有' : rep.spend === 'saved' ? '已写入' : '未变'}`,
            ...(rep.invalid.length === 0
              ? []
              : [
                  `  ⚠ 有 ${rep.invalid.length} 份报告没进库（原件仍在盘上）：`,
                  ...rep.invalid.map((i) => `    ${i.name} —— ${i.reason}`),
                ]),
          ].join('\n'),
        );
        return 0;
      } finally {
        await c.close();
      }
    }
    case 'prune':
      return prune(ctx, url, workspace, deps, io);
    default:
      io.warn(`未知子命令: db ${sub}（可用：status / migrate / sync / prune）`);
      return 2;
  }
}

/**
 * 裁剪：删掉 `--before` 之前的读数。
 *
 * 为什么必须有 `--yes`：这是本工具里**唯一**会真正丢掉审计证据的动作。账本是
 * append-only 的，一旦删掉就没有第二处可恢复（文件那边可能早就被清过）。所以
 * 默认只打印"会删多少"，让人看一眼再决定。
 */
async function prune(
  ctx: CliContext,
  url: string,
  workspace: string,
  deps: DbDeps,
  io: NonNullable<DbDeps['out']>,
): Promise<number> {
  const before = strFlag(ctx.flags, 'before');
  if (before === undefined) {
    io.warn('prune 需要 --before <ISO 时刻>，例如 --before 2026-10-01T00:00:00Z');
    return 2;
  }
  const cutoff = new Date(before);
  if (Number.isNaN(cutoff.getTime())) {
    io.warn(`--before 不是合法时刻：${before}`);
    return 2;
  }
  const yes = boolFlag(ctx.flags, 'yes');
  const c = await deps.openClient(url);
  try {
    const counts = await c.client.query(
      `select
         (select count(*) from harness_eval_run
           where workspace = $1 and coalesce(finished_at, ingested_at) < $2) as runs,
         (select count(*) from harness_rsi_cycle
           where workspace = $1 and coalesce(at, now()) < $2) as cycles,
         (select count(*) from harness_rsi_journal
           where workspace = $1 and at < $2) as journal`,
      [workspace, cutoff.toISOString()],
    );
    const row = (counts.rows[0] ?? {}) as Record<string, unknown>;
    const n = (k: string): number => {
      const v = row[k];
      return typeof v === 'number' ? v : Number(v ?? 0);
    };
    const line = `将删除 ${cutoff.toISOString()} 之前：报告 ${n('runs')} · 轮次 ${n('cycles')} · 账本 ${n('journal')}`;
    if (!yes) {
      io.say(`${line}\n（这只是预览。确认要删就加 --yes）`);
      return 0;
    }
    await c.client.query('BEGIN');
    try {
      await c.client.query(
        'delete from harness_eval_run where workspace = $1 and coalesce(finished_at, ingested_at) < $2',
        [workspace, cutoff.toISOString()],
      );
      await c.client.query(
        'delete from harness_rsi_cycle where workspace = $1 and coalesce(at, now()) < $2',
        [workspace, cutoff.toISOString()],
      );
      await c.client.query('delete from harness_rsi_journal where workspace = $1 and at < $2', [
        workspace,
        cutoff.toISOString(),
      ]);
      await c.client.query('COMMIT');
    } catch (e) {
      await c.client.query('ROLLBACK').catch(() => undefined);
      throw new HarnessError(
        'store.unavailable',
        `裁剪失败，已回滚：${e instanceof Error ? e.message : String(e)}`,
        e,
      );
    }
    io.say(`已删除。${line}`);
    return 0;
  } finally {
    await c.close();
  }
}

async function schemaState(client: {
  query(text: string, params?: unknown[]): Promise<{ rows: readonly unknown[] }>;
}): Promise<{ expected: number; pending: number[] }> {
  const { MIGRATIONS, SCHEMA_VERSION } = await import('../../store/schema.js');
  const res = await client.query('select version from harness_migration');
  const have = new Set(
    res.rows.map((r) => (r as { version?: unknown }).version).filter((v) => typeof v === 'number'),
  );
  return {
    expected: SCHEMA_VERSION,
    pending: MIGRATIONS.filter((m) => !have.has(m.version)).map((m) => m.version),
  };
}

/**
 * 连接串的展示形态：只留 host/port/db，口令与用户名一律不出现在终端里。
 *
 * 这条不是洁癖：`harness db status` 的输出会被贴进工单、聊天、CI 日志，而连接串里
 * 通常带着口令。见过的真实事故就是"排查记录里贴了 DSN"。
 */
function describeUrl(url: string): string {
  try {
    const u = new URL(url);
    const db = u.pathname.replace(/^\//, '') || '(default)';
    return `${u.hostname}${u.port === '' ? '' : `:${u.port}`}/${db}`;
  } catch {
    return '(连接串无法解析)';
  }
}

/** 供 `serve` 打印用：不暴露细节的一句话 */
export function describeStore(config: HarnessConfig): string {
  const url = resolveDbUrl(config);
  if (url === undefined) return '文件（.workspace）';
  return `Postgres ${describeUrl(url)} · 工作区 ${storeWorkspace(config)}`;
}
