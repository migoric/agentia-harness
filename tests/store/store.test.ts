import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { PgClient } from '@migor/agentia-pg';
import { loadConfig } from '../../src/config/index.ts';
import { resolveDbUrl, storeWorkspace } from '../../src/store/connect.ts';
import { FileStore } from '../../src/store/fs.ts';
import { syncWorkspace } from '../../src/store/ingest.ts';
import { PgStore } from '../../src/store/pg.ts';
import { MIGRATIONS, SCHEMA_VERSION } from '../../src/store/schema.ts';
import { splitStatements } from '../../src/store/sql-split.ts';
import { clampLimit, clampOffset, contentHash, workspaceKey } from '../../src/store/types.ts';
import { cleanupFixtures, storeFixture, write } from '../helpers/store-fixture.ts';

/**
 * 读数层的测试。
 *
 * 用 **PGlite**（真 Postgres 编到 wasm）而不是 mock：这一层最容易错的地方全是 SQL 本身
 * —— `coalesce(array_agg(...) filter (...))` 的空值形状、`on conflict` 的幂等、`bigint`
 * 的溢出范围、`timestamptz` 与字符串的往返。mock 掉 SQL 就等于把要测的东西测没了。
 *
 * 同一份夹具同时喂给 `PgStore` 与 `FileStore`，并断言"两个后端对同一份数据给出同一组
 * 结论" —— 这是 `ReadStore` 这个接口存在的全部理由，不测就等于没做。
 */

after(() => {
  // PGlite 自己的临时目录由它管；这里只清夹具
  cleanupFixtures();
});

const fixture = storeFixture;

/** PGlite → `PgClient`。形状刚好够：`query(text, params)` 返回 `{ rows }` */
function pgliteClient(pg: PGlite): PgClient {
  return {
    query: (text: string, params?: unknown[]) => pg.query(text, params),
  } as unknown as PgClient;
}

async function seeded(): Promise<{
  pg: PGlite;
  store: PgStore;
  config: ReturnType<typeof loadConfig>;
}> {
  const root = fixture();
  const config = loadConfig(root);
  const pg = new PGlite();
  const client = pgliteClient(pg);
  const { migrate } = await import('../../src/store/connect.ts');
  await migrate(client);
  await syncWorkspace(client, config);
  return { pg, store: new PgStore(client, storeWorkspace(config)), config };
}

describe('读数层 · 迁移', () => {
  it('建表、写版本、重复执行是幂等的', async () => {
    const pg = new PGlite();
    const client = pgliteClient(pg);
    const { migrate } = await import('../../src/store/connect.ts');

    const first = await migrate(client);
    assert.deepEqual(
      first.applied,
      MIGRATIONS.map((m) => m.version),
    );
    assert.equal(first.current, SCHEMA_VERSION);

    // 幂等：第二次不该再"应用"任何迁移。这一条很重要 —— 容器每次启动都会跑它
    const second = await migrate(client);
    assert.deepEqual(second.applied, []);
    assert.equal(second.current, SCHEMA_VERSION);
  });

  it('迁移脚本被拆成单条（PGlite 拒绝一次多条语句）', async () => {
    const stmts = splitStatements(MIGRATIONS[0]?.sql ?? '');
    assert.ok(stmts.length > 5, `应该拆出多条语句，实得 ${stmts.length}`);
    // 注释里的分号不该被当成语句边界
    assert.equal(splitStatements('-- a; b\nselect 1').length, 1);
  });
});

describe('读数层 · 回填', () => {
  it('首次全为新增，第二次全为未变（内容指纹做幂等键）', async () => {
    const root = fixture();
    const config = loadConfig(root);
    const pg = new PGlite();
    const client = pgliteClient(pg);
    const { migrate } = await import('../../src/store/connect.ts');
    await migrate(client);

    const first = await syncWorkspace(client, config);
    assert.equal(first.runs.inserted, 2);
    assert.equal(first.cycles.inserted, 1);
    assert.equal(first.journal.inserted, 2);
    assert.equal(first.spend, 'saved');
    assert.deepEqual(first.invalid, []);

    const again = await syncWorkspace(client, config);
    assert.deepEqual(again.runs, { inserted: 0, updated: 0, skipped: 2 });
    assert.deepEqual(again.cycles, { inserted: 0, updated: 0, skipped: 1 });
    assert.deepEqual(again.journal, { inserted: 0, updated: 0, skipped: 2 });
  });
});

describe('读数层 · Postgres 后端', () => {
  it('报告列表按时间倒序，成本未知时是 null 而不是 0', async () => {
    const { store } = await seeded();
    const page = await store.runs({ limit: 10 });
    assert.equal(page.total, 2);
    assert.equal(page.items[0]?.name, '2026-11-02T00-00-00-000Z.json');
    assert.equal(page.items[0]?.costUsd, 0.0125);
    assert.equal(page.items[0]?.costKnown, true);
    // 老报告没定价：`null` = 不知道，`0` 会被读成"这次没花钱"
    assert.equal(page.items[1]?.costUsd, null);
    assert.equal(page.items[1]?.costKnown, false);
  });

  it('过滤与分页', async () => {
    const { store } = await seeded();
    assert.equal((await store.runs({ onlyFailed: true })).total, 1);
    assert.equal((await store.runs({ q: '11-02' })).total, 1);
    const firstPage = await store.runs({ limit: 1, offset: 0 });
    const secondPage = await store.runs({ limit: 1, offset: 1 });
    assert.equal(firstPage.items.length, 1);
    assert.notEqual(firstPage.items[0]?.name, secondPage.items[0]?.name);
  });

  it('报告详情带用例明细，单数 failure 被折成 failures 数组', async () => {
    const { store } = await seeded();
    const detail = await store.run('2026-11-01T00-00-00-000Z.json');
    assert.ok(detail);
    assert.equal(detail.cases.length, 2);
    const failed = detail.cases.find((c) => c.name === 'case-b');
    assert.deepEqual(failed?.failures, ['正文不匹配 /结论：/']);
    const ok = detail.cases.find((c) => c.name === 'case-a');
    assert.equal(ok?.task, '算一下这张票的逾期天数');
    assert.equal(ok?.samples, 2);
    assert.deepEqual(ok?.skills, ['billing']);
    // 原件随报告存了一份，页面才可能不依赖盘
    assert.ok(detail.raw !== null);
    assert.equal(await store.run('不存在.json'), null);
  });

  it('轮次带采纳集合与门拒绝原因', async () => {
    const { store } = await seeded();
    const list = await store.cycles(10);
    assert.equal(list.length, 1);
    assert.deepEqual(list[0]?.acceptedIds, ['p-keep']);
    assert.deepEqual(list[0]?.targets, ['agent:main', 'skill:example']);
    assert.equal(list[0]?.shrink, true);

    const detail = await store.cycle('cycle-1');
    assert.ok(detail);
    const kept = detail.verifiedDetail.find((v) => v.proposalId === 'p-keep');
    const dropped = detail.verifiedDetail.find((v) => v.proposalId === 'p-drop');
    assert.equal(kept?.adopted, true);
    assert.equal(kept?.gateReason, undefined); // 采纳的不编一个"通过"的理由
    assert.equal(dropped?.adopted, false);
    assert.equal(dropped?.gateReason, '通过率没变，token 涨 21.3%');
    assert.equal(await store.cycle('没这一轮'), null);
  });

  it('账本：正序、可按类型与结论筛、总数与两侧计数一致', async () => {
    const { store } = await seeded();
    const all = await store.journal({ limit: 50 });
    assert.equal(all.total, 2);
    assert.equal(all.accepted, 1);
    assert.equal(all.rejected, 1);
    assert.equal(all.entries.length, 2);

    const rejected = await store.journal({ status: 'rejected' });
    assert.equal(rejected.entries.length, 1);
    assert.equal(rejected.entries[0]?.kind, 'code');
    // 计数跟着筛选走（筛出来 1 条、标题也说 1 条）。反过来"筛选不动计数"会让
    // 页面上出现"共 2 条"却只列出 1 条的局面，而没人能解释差的那一条
    assert.equal(rejected.total, 1);
    assert.equal(rejected.accepted, 0);
    assert.equal(rejected.rejected, 1);

    const code = await store.journal({ kind: 'code' });
    assert.equal(code.entries.length, 1);
    assert.equal((await store.journal({ q: 'agent:main' })).entries.length, 1);
  });

  it('趋势点按时间正序，预算窗口带美元与轮数', async () => {
    const { store } = await seeded();
    const trend = await store.trend(10);
    assert.equal(trend.length, 2);
    const head = trend[0]?.finishedAt;
    const tail = trend[1]?.finishedAt;
    assert.ok(head != null && tail != null);
    assert.ok(head < tail, '趋势点必须按时间正序，图表才不用自己再排');
    assert.equal(trend[1]?.passRate, 1);

    const spend = await store.spend();
    assert.ok(spend);
    assert.equal(spend.runs, 11);
    assert.ok(Math.abs(spend.usd - 0.0342) < 1e-9);
  });

  it('统计数字与 schema 版本、占用大小', async () => {
    const { store } = await seeded();
    const stats = await store.stats();
    assert.equal(stats.backend, 'postgres');
    assert.equal(stats.runs, 2);
    assert.equal(stats.cycles, 1);
    assert.equal(stats.journal, 2);
    assert.equal(stats.liveAccepted, 1);
    assert.equal(stats.schemaVersion, SCHEMA_VERSION);
    assert.ok((stats.bytes ?? 0) > 0);
  });
});

describe('读数层 · 文件后端', () => {
  it('与库后端对同一份工作区给出同样的结论', async () => {
    const { store: dbStore, config } = await seeded();
    const fileStore = new FileStore(config);

    const [dbRuns, fileRuns] = await Promise.all([
      dbStore.runs({ limit: 10 }),
      fileStore.runs({ limit: 10 }),
    ]);
    assert.equal(fileRuns.total, dbRuns.total);
    assert.deepEqual(
      fileRuns.items.map((r) => [r.name, r.passed, r.total, r.costUsd]),
      dbRuns.items.map((r) => [r.name, r.passed, r.total, r.costUsd]),
    );

    const [dbCycle, fileCycle] = await Promise.all([dbStore.cycles(5), fileStore.cycles(5)]);
    assert.deepEqual(
      fileCycle.map((c) => [c.cycleId, c.accepted, c.verified]),
      dbCycle.map((c) => [c.cycleId, c.accepted, c.verified]),
    );

    const [dbJournal, fileJournal] = await Promise.all([
      dbStore.journal({ limit: 10 }),
      fileStore.journal({ limit: 10 }),
    ]);
    assert.equal(fileJournal.total, dbJournal.total);
    assert.equal(fileJournal.accepted, dbJournal.accepted);

    // 趋势图最容易分叉：库按 `passed/total` 算，文件按报告里的 `passRate` 字段取。
    // 这份夹具**故意不写** `passRate`，就是为了钉住"两边都按分数算"这条
    const [dbTrend, fileTrend] = await Promise.all([dbStore.trend(10), fileStore.trend(10)]);
    assert.deepEqual(
      fileTrend.map((t) => t.passRate),
      dbTrend.map((t) => t.passRate),
    );
  });

  it('坏报告进 invalid 而不是让整页失败', async () => {
    const root = fixture();
    const config = loadConfig(root);
    write(join(root, '.workspace', 'reports', 'broken.json'), '{ 这不是 JSON');
    const page = await new FileStore(config).runs({ limit: 10 });
    assert.equal(page.invalid.length, 1);
    assert.equal(page.invalid[0]?.name, 'broken.json');
    // 坏一份不该带走另外两份
    assert.equal(page.total, 2);
  });

  it('文件后端的统计没有 schema 版本', async () => {
    const root = fixture();
    const stats = await new FileStore(loadConfig(root)).stats();
    assert.equal(stats.backend, 'file');
    assert.equal(stats.schemaVersion, null);
    assert.equal(stats.runs, 2);
    assert.ok((stats.bytes ?? 0) > 0);
  });
});

describe('读数层 · 纯函数', () => {
  it('工作区键：配了 appName 用它，没配用目录名，且被规范化', () => {
    assert.equal(workspaceKey({ appName: 'My Agent', root: '/x/y' }), 'my-agent');
    assert.equal(workspaceKey({ appName: 'harness', root: '/x/Some Dir' }), 'some-dir');
    assert.equal(workspaceKey({ appName: 'harness', root: '/' }), 'default');
  });

  it('连接串只认环境变量名，不认字面量', () => {
    const config = loadConfig(fixture());
    delete process.env.HARNESS_TEST_DB;
    assert.equal(resolveDbUrl(config), undefined);
    process.env.HARNESS_TEST_DB = 'postgres://u@h/db';
    // 配置里写的是变量名：把它当成连接串直接返回，等于让 DSN 出现在配置文件里
    assert.equal(resolveDbUrl(config), 'postgres://u@h/db');
    process.env.HARNESS_TEST_DB = '   ';
    assert.equal(resolveDbUrl(config), undefined);
    delete process.env.HARNESS_TEST_DB;
  });

  it('分页参数夹在 1..500', () => {
    assert.equal(clampLimit(undefined), 50);
    assert.equal(clampLimit(0), 1);
    assert.equal(clampLimit(10_000), 500);
    assert.equal(clampOffset(-5), 0);
    assert.equal(clampOffset(undefined), 0);
  });

  it('内容指纹对键顺序不敏感，对内容敏感', () => {
    assert.equal(contentHash({ a: 1, b: [2, 3] }), contentHash({ b: [2, 3], a: 1 }));
    assert.notEqual(contentHash({ a: 1 }), contentHash({ a: 2 }));
  });
});
