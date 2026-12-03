import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import type { PgClient } from '@migor/agentia-pg';
import { migrate } from '../../src/store/connect.ts';
import { MIGRATIONS, SCHEMA_VERSION } from '../../src/store/schema.ts';
import { splitStatements } from '../../src/store/sql-split.ts';

/**
 * `docs/schema.sql` 的守门测试。
 *
 * 这份文件是从 `MIGRATIONS` 生成的**影子**（`npm run db:ddl`）。影子最容易出的两种错
 * 恰好都不显眼：一是生成之后又加了迁移、忘了重新生成（文件落后，但谁也不会发现，
 * 因为它照样能跑）；二是生成的 DDL 看着像那么回事、实际在 PG 上建不出等价的结构
 * （比如漏了个 `not null`、把 `numeric` 写成 `real`）。
 *
 * 所以这里不比对文本，比对**结构**：两个干净的库，一个跑 DDL、一个跑迁移，再把
 * `information_schema` / `pg_constraint` / `pg_indexes` / `pg_views` 拼成快照，断言
 * 完全一致。文本比对只能证明「文件没被手改过」，结构比对才能证明「它说的是真的」。
 *
 * 第三条断言针对的是最实用的那个场景：只拿到 DDL 的环境（托管 PG 不给 exec 口）
 * 先手工建库，之后容器启动还会跑一遍 `db migrate`。那一下必须不炸 —— 否则「这份
 * DDL 能用来部署」就是句空话。
 */

const schemaSql = readFileSync(
  fileURLToPath(new URL('../../docs/schema.sql', import.meta.url)),
  'utf8',
);

function client(pg: PGlite): PgClient {
  return {
    query: (text: string, params?: unknown[]) => pg.query(text, params),
  } as unknown as PgClient;
}

async function applyAll(pg: PGlite, sql: string): Promise<void> {
  for (const stmt of splitStatements(sql)) {
    if (stmt.trim() === '') continue;
    await pg.query(stmt);
  }
}

/** 结构的可比快照：列（含默认值）、约束、索引、视图 */
async function shapeOf(pg: PGlite) {
  const cols = await pg.query<Record<string, unknown>>(`
    select table_name, column_name, data_type, is_nullable,
           coalesce(column_default, '') as column_default
    from information_schema.columns
    where table_schema = 'public'
    order by table_name, ordinal_position`);
  const constraints = await pg.query<Record<string, unknown>>(`
    select conrelid::regclass::text as tbl, conname as name,
           pg_get_constraintdef(oid) as def
    from pg_constraint
    where connamespace = 'public'::regnamespace
    order by tbl, name`);
  const indexes = await pg.query<Record<string, unknown>>(`
    select indexname as name, indexdef as def
    from pg_indexes
    where schemaname = 'public'
    order by indexname`);
  const views = await pg.query<Record<string, unknown>>(`
    select viewname as name, definition as def
    from pg_views
    where schemaname = 'public'
    order by viewname`);
  return {
    columns: cols.rows,
    constraints: constraints.rows,
    indexes: indexes.rows,
    views: views.rows,
  };
}

describe('读数库 DDL（docs/schema.sql）', () => {
  it('建出的结构与迁移逐项一致', async () => {
    const ours = new PGlite();
    const theirs = new PGlite();
    try {
      await applyAll(ours, schemaSql);
      await migrate(client(theirs));

      const fromDdl = await shapeOf(ours);
      const fromMigrations = await shapeOf(theirs);

      // 先给个「不是空对空」的前提：空库也能让两边相等，那这条断言就白写了
      assert.ok(fromDdl.columns.length >= 60, `列数 ${fromDdl.columns.length} 太少，像是没建全`);
      assert.equal(fromDdl.views.length, 1, 'harness_journal_live 视图没建出来');
      assert.ok(
        fromDdl.columns.some((c) => c.table_name === 'harness_workspace'),
        'schema.sql 里没有 harness_workspace（那份过时的提案式 DDL 就是这个症状）',
      );
      assert.ok(
        fromDdl.columns.some((c) => c.table_name === 'harness_rsi_spend'),
        'schema.sql 里没有 harness_rsi_spend',
      );

      assert.deepEqual(fromDdl, fromMigrations, 'schema.sql 与 MIGRATIONS 建出的结构不一致');
    } finally {
      await ours.close();
      await theirs.close();
    }
  });

  it('重复执行不改变结构 —— 手工建完再建一次是安全的', async () => {
    const pg = new PGlite();
    try {
      await applyAll(pg, schemaSql);
      const once = await shapeOf(pg);
      await applyAll(pg, schemaSql);
      assert.deepEqual(await shapeOf(pg), once);
    } finally {
      await pg.close();
    }
  });

  it('手工建完之后再跑 migrate 不炸，并补上版本记录', async () => {
    const pg = new PGlite();
    try {
      await applyAll(pg, schemaSql);
      // 表已经在了，但 harness_migration 还是空的 —— 正是「先照 DDL 建库，再起容器」的形状
      const before = await pg.query<{ n: number }>(
        'select count(*)::int as n from harness_migration',
      );
      assert.equal(before.rows[0]?.n, 0);

      const out = await migrate(client(pg));
      assert.deepEqual(
        out.applied,
        MIGRATIONS.map((m) => m.version),
      );
      assert.equal(out.current, SCHEMA_VERSION);

      const after = await pg.query<{ n: number }>(
        'select count(*)::int as n from harness_migration',
      );
      assert.equal(after.rows[0]?.n, MIGRATIONS.length);
    } finally {
      await pg.close();
    }
  });
});
