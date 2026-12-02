import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { PgClient } from '@migor/agentia-pg';
import type { Flags } from '../../src/cli/args.ts';
import { type DbDeps, dbCommand, describeStore } from '../../src/cli/commands/db.ts';
import type { CliContext } from '../../src/cli/context.ts';
import { loadConfig } from '../../src/config/index.ts';
import { cleanupFixtures, storeFixture } from '../helpers/store-fixture.ts';

/**
 * `harness db` 的四个子命令。
 *
 * 这条命令是容器启动链路的一环（entrypoint 先 `migrate` 再 `sync`，最后才 `serve`），
 * 所以它必须有测试；而它原来一行都不被覆盖，原因是"必须连真库"。
 * `dbCommand(ctx, sub, deps)` 的连接注入点就是为此加的 —— 用一个 PGlite 冒充 PG。
 *
 * 断言分两类：退出码（编排靠它判断要不要重启）与**输出内容**（人靠它判断发生了什么）。
 * 后者里有一条是安全断言：DSN 里的口令不许出现在任何一行输出里。
 */

after(() => cleanupFixtures());

/** 把 stdout/stderr 抓住，返回缓冲与还原函数 */
function capture(): { out: string[]; restore(): void } {
  const out: string[] = [];
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  return {
    out,
    restore() {
      process.stdout.write = stdout;
      process.stderr.write = stderr;
    },
  };
}

function pgliteDeps(pg: PGlite): DbDeps {
  const open = async (): Promise<{ client: PgClient; close(): Promise<void> }> => ({
    client: {
      query: (text: string, params?: unknown[]) => pg.query(text, params),
    } as unknown as PgClient,
    close: async () => undefined,
  });
  return { openClient: open, openPool: open };
}

function ctxFor(flags: Record<string, string | true> = {}): {
  ctx: CliContext;
  config: ReturnType<typeof loadConfig>;
} {
  const config = loadConfig(storeFixture());
  return {
    config,
    ctx: { root: config.root, config, flags: flags as Flags, agent: undefined, needsModel: false },
  };
}

async function withDb<T>(fn: (pg: PGlite, deps: DbDeps) => Promise<T>): Promise<T> {
  const pg = new PGlite();
  try {
    return await fn(pg, pgliteDeps(pg));
  } finally {
    await pg.close();
  }
}

describe('db 命令', () => {
  it('没配库时四个子命令都退 2 并说清要用哪个环境变量', async () => {
    const { ctx } = ctxFor();
    delete process.env.HARNESS_TEST_DB;
    for (const sub of ['status', 'migrate', 'sync', 'prune']) {
      const cap = capture();
      try {
        assert.equal(await dbCommand(ctx, sub), 2, `${sub} 没配库时应退 2 而不是假装成功`);
      } finally {
        cap.restore();
      }
      assert.match(cap.out.join(''), /HARNESS_TEST_DB/);
      // 空跑一次然后报"0 条"会让人以为库是空的，而不是"没连库"
      assert.match(cap.out.join(''), /没有配置读数库/);
    }
  });

  it('migrate 建表，重复执行退 0 且不再应用迁移', async () => {
    const { ctx } = ctxFor();
    process.env.HARNESS_TEST_DB = 'postgres://u@127.0.0.1:1/db';
    try {
      await withDb(async (pg, deps) => {
        const cap = capture();
        try {
          assert.equal(await dbCommand(ctx, 'migrate', deps), 0);
          assert.match(cap.out.join(''), /已迁移/);
          cap.out.length = 0;
          assert.equal(await dbCommand(ctx, 'migrate', deps), 0);
          assert.match(cap.out.join(''), /已是最新/);
        } finally {
          cap.restore();
        }
        const rows = await pg.query<{ version: number }>('select version from harness_migration');
        assert.ok(rows.rows.length >= 1);
      });
    } finally {
      delete process.env.HARNESS_TEST_DB;
    }
  });

  it('status 只读：跑完不会替你迁移', async () => {
    const { ctx } = ctxFor();
    process.env.HARNESS_TEST_DB = 'postgres://u@127.0.0.1:1/db';
    try {
      await withDb(async (pg, deps) => {
        // 没有 schema 时 status 应该失败（而不是悄悄建表）——它连 harness_migration 都读不到
        const cap = capture();
        try {
          await assert.rejects(() => dbCommand(ctx, 'status', deps));
        } finally {
          cap.restore();
        }
        const tables = await pg.query<{ count: string }>(
          "select count(*)::text as count from information_schema.tables where table_schema = 'public'",
        );
        assert.equal(tables.rows[0]?.count, '0', 'status 不许写库，一张表都不该建出来');

        const cap2 = capture();
        try {
          assert.equal(await dbCommand(ctx, 'migrate', deps), 0);
          cap2.out.length = 0;
          assert.equal(await dbCommand(ctx, 'status', deps), 0);
          const text = cap2.out.join('');
          assert.match(text, /schema：1（代码期望 1）/);
          assert.match(text, /已最新/);
          assert.match(text, /读数：报告 0 · 轮次 0 · 账本 0/);
          // 展示用的连接串不许带口令
          assert.match(text, /^库：127\.0\.0\.1:1\/db · 工作区/m);
          assert.doesNotMatch(text, /u@/);
        } finally {
          cap2.restore();
        }
      });
    } finally {
      delete process.env.HARNESS_TEST_DB;
    }
  });

  it('sync 回填工作区，第二次全为未变', async () => {
    const { ctx } = ctxFor();
    process.env.HARNESS_TEST_DB = 'postgres://u@127.0.0.1:1/db';
    try {
      await withDb(async (pg, deps) => {
        const cap = capture();
        try {
          assert.equal(await dbCommand(ctx, 'sync', deps), 0);
          const first = cap.out.join('');
          assert.match(first, /报告：新增 2/);
          assert.match(first, /轮次：新增 1/);
          assert.match(first, /账本：新增 2/);
          assert.match(first, /预算窗口：已写入/);

          cap.out.length = 0;
          assert.equal(await dbCommand(ctx, 'sync', deps), 0);
          assert.match(cap.out.join(''), /报告：新增 0 · 更新 0 · 未变 2/);
        } finally {
          cap.restore();
        }
        const runs = await pg.query<{ count: string }>(
          'select count(*)::text as count from harness_eval_run',
        );
        assert.equal(runs.rows[0]?.count, '2');
      });
    } finally {
      delete process.env.HARNESS_TEST_DB;
    }
  });

  it('prune：缺 --before 退 2、日期不合法退 2、不带 --yes 只预览、带 --yes 才删', async () => {
    const { ctx } = ctxFor();
    process.env.HARNESS_TEST_DB = 'postgres://u@127.0.0.1:1/db';
    try {
      await withDb(async (pg, deps) => {
        const seed = capture();
        try {
          await dbCommand(ctx, 'sync', deps);
        } finally {
          seed.restore();
        }

        const a = capture();
        try {
          assert.equal(await dbCommand(ctx, 'prune', deps), 2);
          assert.match(a.out.join(''), /需要 --before/);
        } finally {
          a.restore();
        }

        const b = capture();
        try {
          assert.equal(await dbCommand(ctxFor({ before: '不是日期' }).ctx, 'prune', deps), 2);
          assert.match(b.out.join(''), /不是合法时刻/);
        } finally {
          b.restore();
        }

        const preview = ctxFor({ before: '2099-01-01T00:00:00Z' });
        const c = capture();
        try {
          assert.equal(await dbCommand(preview.ctx, 'prune', deps), 0);
          assert.match(c.out.join(''), /将删除.*报告 2/);
          assert.match(c.out.join(''), /这只是预览/);
        } finally {
          c.restore();
        }
        const still = await pg.query<{ count: string }>(
          'select count(*)::text as count from harness_eval_run',
        );
        assert.equal(still.rows[0]?.count, '2', '预览不许真的删');

        const real = capture();
        try {
          const ctxYes = ctxFor({ before: '2099-01-01T00:00:00Z', yes: true });
          assert.equal(await dbCommand(ctxYes.ctx, 'prune', deps), 0);
          assert.match(real.out.join(''), /已删除/);
        } finally {
          real.restore();
        }
        const gone = await pg.query<{ count: string }>(
          'select count(*)::text as count from harness_eval_run',
        );
        assert.equal(gone.rows[0]?.count, '0');
      });
    } finally {
      delete process.env.HARNESS_TEST_DB;
    }
  });

  it('未知子命令退 2 并列出可用项', async () => {
    const { ctx } = ctxFor();
    process.env.HARNESS_TEST_DB = 'postgres://u@127.0.0.1:1/db';
    try {
      const cap = capture();
      try {
        assert.equal(await dbCommand(ctx, 'erase-everything'), 2);
      } finally {
        cap.restore();
      }
      assert.match(cap.out.join(''), /可用：status \/ migrate \/ sync \/ prune/);
    } finally {
      delete process.env.HARNESS_TEST_DB;
    }
  });

  it('describeStore 只给 host/port/db，口令与用户名不进终端', () => {
    const { config } = ctxFor();
    delete process.env.HARNESS_TEST_DB;
    assert.equal(describeStore(config), '文件（.workspace）');
    process.env.HARNESS_TEST_DB = 'postgres://user:secret@10.0.0.5:55432/harness';
    try {
      const line = describeStore(config);
      assert.match(line, /Postgres 10\.0\.0\.5:55432\/harness/);
      assert.doesNotMatch(line, /secret|user:/);
    } finally {
      delete process.env.HARNESS_TEST_DB;
    }
  });
});
