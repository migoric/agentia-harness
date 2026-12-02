import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { PgClient } from '@migor/agentia-pg';
import { loadConfig } from '../../src/config/index.ts';
import { HarnessError } from '../../src/errors.ts';
import { readCycles } from '../../src/rsi/record/cycles.ts';
import { migrate, openPool, resolveDbUrl, storeWorkspace } from '../../src/store/connect.ts';
import { FileStore } from '../../src/store/fs.ts';
import { buildOverview, openReadStore, withClient } from '../../src/store/index.ts';
import { syncWorkspace } from '../../src/store/ingest.ts';
import {
  casesFromReport,
  cycleSummaryFromRaw,
  summaryFromReport,
  verifiedFromRawCycle,
} from '../../src/store/normalize.ts';
import { cleanupFixtures, storeFixture, write } from '../helpers/store-fixture.ts';

/**
 * 补充面：宽容度解析、重试与降级、增量回填、坏输入。
 *
 * 与 `store.test.ts` 的分工：那边测「两个后端对同一份数据给同一组结论」（正确性），
 * 这边测**边角输入**（历史格式、坏文件、连不上库）。分两个文件是因为前者每加一条
 * 就要多跑一次 PGlite 全量回填，回归时间会翻倍；而这里的用例大多不需要库。
 */

const shapesDirs: string[] = [];

after(() => {
  cleanupFixtures();
  for (const dir of shapesDirs) rmSync(dir, { recursive: true, force: true });
});

/** 只有配置和一份报告的最小工作区：够 loadConfig，不牵扯资产解析 */
function bareProject(config: Record<string, unknown> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-shapes-'));
  shapesDirs.push(root);
  write(join(root, 'harness.config.json'), JSON.stringify({ appName: 'shapes', ...config }));
  return root;
}

function pgliteClient(pg: PGlite): PgClient {
  return {
    query: (text: string, params?: unknown[]) => pg.query(text, params),
  } as unknown as PgClient;
}

describe('normalize · 历史格式的宽容度只放在这一处', () => {
  it('缺 total/passed 时按 cases 推；total 为 0 时通过率是 0 而不是 NaN', () => {
    const derived = summaryFromReport(
      'a.json',
      { cases: [{ name: 'x', passed: true }, { name: 'y', ok: true }, { name: 'z' }] },
      '2026-01-01T00:00:00.000Z',
    );
    assert.equal(derived.total, 3);
    assert.equal(derived.passed, 2, '`ok: true` 是早期字段名，与 passed 等价');
    assert.equal(derived.schemaVersion, 1, '没有 schemaVersion 按 1 读');
    assert.equal(derived.finishedAt, '2026-01-01T00:00:00.000Z', '缺 finishedAt 退到 mtime');

    const empty = summaryFromReport('b.json', { total: 0, passed: 0 }, 'm');
    assert.equal(empty.passRate, 0, '0/0 必须是 0，NaN 会让页面显示 "NaN%"');
  });

  it('成本只认 costKnown：false 或缺席都是 null，不能是 0', () => {
    const unknown = summaryFromReport('a.json', { total: 1, passed: 1, costUsd: 0.5 }, 'm');
    assert.equal(unknown.costUsd, null);
    assert.equal(unknown.costKnown, false);

    const known = summaryFromReport(
      'a.json',
      { total: 1, passed: 1, costUsd: 0.5, costKnown: true },
      'm',
    );
    assert.equal(known.costUsd, 0.5);
    assert.equal(known.costKnown, true);
  });

  it('可选的顶层字段有值才出现（不留下 undefined 的键）', () => {
    const full = summaryFromReport(
      'a.json',
      {
        total: 1,
        passed: 1,
        routeAccuracy: 0.9,
        routeCases: 10,
        agent: 'main@1',
        model: 'm',
        assetFingerprint: 'fp',
        durationMs: 1200,
      },
      'm',
    );
    assert.equal(full.routeAccuracy, 0.9);
    assert.equal(full.routeCases, 10);
    assert.equal(full.agent, 'main@1');
    assert.equal(full.assetsFingerprint, 'fp');
    assert.equal(full.durationMs, 1200);

    const thin = summaryFromReport('a.json', { total: 1, passed: 1 }, 'm');
    assert.equal('agent' in thin, false);
    assert.equal('assetsFingerprint' in thin, false);
    assert.equal('durationMs' in thin, false);
  });

  it('非对象、数组、null 一律当空对象处理，不抛', () => {
    for (const raw of [null, 42, 'x', [1, 2]]) {
      const s = summaryFromReport('a.json', raw, 'm');
      assert.equal(s.total, 0);
      assert.equal(s.passed, 0);
      assert.equal(s.tokens, 0);
      assert.deepEqual(casesFromReport(raw), []);
    }
  });

  it('failures 里的非字符串被丢掉；单数 failure 合并进数组；两者都在时以数组为准', () => {
    const [onlyStrings, both, singleOnly] = casesFromReport({
      cases: [
        { name: 'a', failures: ['真的', 42, '', null, '也算'] },
        { name: 'b', failures: ['数组优先'], failure: '单数被忽略' },
        { name: 'c', failure: '只有单数' },
      ],
    });
    assert.deepEqual(onlyStrings?.failures, ['真的', '也算']);
    assert.deepEqual(both?.failures, ['数组优先']);
    assert.deepEqual(singleOnly?.failures, ['只有单数']);
  });

  it('skills 里的非字符串被过滤；空数组不产出 skills 键', () => {
    const [withSkills, withoutSkills] = casesFromReport({
      cases: [
        { name: 'a', skills: ['billing', 7, null, 'search'] },
        { name: 'b', skills: [] },
      ],
    });
    assert.deepEqual(withSkills?.skills, ['billing', 'search']);
    assert.equal('skills' in (withoutSkills ?? {}), false);
  });

  it('用例的可选指标有值才出现，缺 tokens/iterations 时补 0', () => {
    const [lean, rich] = casesFromReport({
      cases: [
        { name: 'lean' },
        {
          name: 'rich',
          durationMs: 10,
          stopReason: 'done',
          routedTo: 'main',
          task: 't',
          excerpt: 'e',
          traceId: 'tr',
          toolCalls: 3,
          peakContextTokens: 900,
          compactions: 1,
          samples: 2,
          passedSamples: 1,
        },
      ],
    });
    assert.equal(lean?.tokens, 0);
    assert.equal(lean?.iterations, 0);
    assert.equal(lean?.passed, false);
    assert.equal('durationMs' in (lean ?? {}), false);

    assert.equal(rich?.toolCalls, 3);
    assert.equal(rich?.peakContextTokens, 900);
    assert.equal(rich?.compactions, 1);
    assert.equal(rich?.stopReason, 'done');
    assert.equal(rich?.excerpt, 'e');
    assert.equal(rich?.traceId, 'tr');
    assert.equal(rich?.samples, 2);
    assert.equal(rich?.passedSamples, 1);
  });

  it('轮次摘要：target 不是字符串就忽略，缺 cycleId 用文件名兜底', () => {
    const s = cycleSummaryFromRaw(
      {
        verified: [
          { proposal: { patch: { target: 'agent:main' } } },
          { proposal: { patch: { target: 42 } } },
          { proposal: {} },
          'not-an-object',
        ],
        accepted: [{ id: 'p1' }, { id: '' }, {}],
        tokens: 10,
        shrink: 'yes',
      },
      'fallback-id',
    );
    assert.equal(s.cycleId, 'fallback-id');
    assert.equal(s.at, null);
    assert.equal(s.verified, 4);
    assert.deepEqual(s.acceptedIds, ['p1'], '空 id 与缺 id 都不算采纳记录');
    assert.deepEqual(s.targets, ['agent:main']);
    assert.equal(s.tokens, 10);
    assert.equal('shrink' in s, false, 'shrink 只认布尔，字符串不是"没简化"而是"不知道"');
  });

  it('验证行：baseline/candidate 缺数字时是 null，缺 patch 时不产出 patch 键', () => {
    const rows = verifiedFromRawCycle(
      {
        verified: [
          {
            proposal: { id: 'p1', patch: { target: 'agent:main' } },
            baseline: { passed: 1, total: 2 },
            candidate: { passed: 2, total: 2 },
          },
          { proposal: { id: 'p2' }, baseline: { passed: 1 }, candidate: {} },
        ],
      },
      new Set(['p1']),
    );
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0]?.baseline, { passed: 1, total: 2 });
    assert.equal(rows[0]?.adopted, true);
    assert.deepEqual(rows[0]?.patch, { target: 'agent:main' });
    // 只有一个数字不算"知道成绩"：缺一半就是 null，不做 0 兜底
    assert.equal(rows[1]?.baseline, null);
    assert.equal(rows[1]?.after, null);
    assert.equal(rows[1]?.adopted, false);
    assert.equal('patch' in (rows[1] ?? {}), false);
  });
});

describe('connect · 竞态重试与"连不上就响亮失败"', () => {
  it('竞态码会被重试，第二次成功就当没事发生', async () => {
    const pg = new PGlite();
    const real = pgliteClient(pg);
    let thrown = 0;
    const client = {
      query: async (text: string, params?: unknown[]) => {
        if (thrown === 0) {
          thrown += 1;
          throw Object.assign(new Error('tuple concurrently updated'), { code: '40P01' });
        }
        return real.query(text, params as unknown[]);
      },
    } as unknown as PgClient;

    const result = await migrate(client);
    assert.equal(thrown, 1);
    assert.ok(result.applied.length > 0, '重试后应该把迁移跑完');

    // 再跑一次不该重复应用（幂等是容器每次启动的前提）
    const again = await migrate(client);
    assert.deepEqual(again.applied, []);
  });

  it('重试耗尽仍失败 ⇒ HarnessError store.unavailable，消息里带 PG 码', async () => {
    let calls = 0;
    const client = {
      query: async () => {
        calls += 1;
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
      },
    } as unknown as PgClient;

    await assert.rejects(
      () => migrate(client),
      (e: unknown) => {
        assert.ok(e instanceof HarnessError);
        assert.equal(e.code, 'store.unavailable');
        assert.match(e.message, /40P01/);
        assert.match(e.message, /deadlock detected/);
        return true;
      },
    );
    assert.equal(calls, 3, '竞态码要试满 3 次才放弃');
  });

  it('非竞态错误立即放弃，不浪费 3 次重试', async () => {
    let calls = 0;
    const client = {
      query: async () => {
        calls += 1;
        throw Object.assign(new Error('permission denied'), { code: '42501' });
      },
    } as unknown as PgClient;

    await assert.rejects(() => migrate(client), HarnessError);
    assert.equal(calls, 1, '"没权限"重试三次不会变成"有权限"');
  });

  it('抛出来的不是 Error 对象时也能包成 HarnessError（不留裸字符串）', async () => {
    const client = {
      query: async () => {
        throw 'connection reset';
      },
    } as unknown as PgClient;

    await assert.rejects(
      () => migrate(client),
      (e: unknown) => {
        assert.ok(e instanceof HarnessError);
        assert.match(e.message, /connection reset/);
        return true;
      },
    );
  });

  it('连接串从环境变量取，且空串等于没配', () => {
    const saved = process.env.HARNESS_TEST_DB;
    try {
      const config = loadConfig(bareProject({ store: { urlEnv: 'HARNESS_TEST_DB' } }));
      process.env.HARNESS_TEST_DB = 'postgres://u:p@h/db';
      assert.equal(resolveDbUrl(config), 'postgres://u:p@h/db');

      process.env.HARNESS_TEST_DB = '   ';
      assert.equal(resolveDbUrl(config), undefined, '空白串按"没配"处理，否则会拼出一个坏连接');

      delete process.env.HARNESS_TEST_DB;
      assert.equal(resolveDbUrl(config), undefined);
    } finally {
      if (saved === undefined) delete process.env.HARNESS_TEST_DB;
      else process.env.HARNESS_TEST_DB = saved;
    }
  });

  it('工作区标识：配置显式给了就用它，否则由 appName 推', () => {
    const explicit = loadConfig(bareProject({ store: { workspace: 'team-a' } }));
    assert.equal(storeWorkspace(explicit), 'team-a');

    const derived = loadConfig(bareProject({ appName: 'My App' }));
    assert.match(storeWorkspace(derived), /^[a-z0-9][a-z0-9_-]{0,62}$/, '必须是合法标识符');
  });

  it('连不上库时 openPool 立刻抛，且错误消息里没有口令', async () => {
    // 端口 1 上不会有 PG。这条守两件事：
    // 1) 不能在"构造了一个池"之后就返回 —— 那要等第一个页面请求才炸，服务已经是 500 状态；
    // 2) 抛出的消息会进容器日志，连接串里的口令必须被抹掉。
    await assert.rejects(
      () => openPool('postgres://u:sup3r-secret@127.0.0.1:1/none'),
      (e: unknown) => {
        assert.ok(e instanceof HarnessError);
        assert.equal(e.code, 'store.unavailable');
        assert.match(e.message, /连不上读数库/);
        assert.doesNotMatch(e.message, /sup3r-secret/, '口令不能进日志');
        assert.match(e.message, /u:\*\*\*@/, '用户名可以留，口令抹成 ***');
        return true;
      },
    );
  });

  it('连接串不是合法 URL 时也给出可读的错误，而不是抛 URL 解析异常', async () => {
    await assert.rejects(
      () => openPool('这不是连接串'),
      (e: unknown) => {
        assert.ok(e instanceof HarnessError);
        assert.match(e.message, /连接串不是合法 URL/);
        return true;
      },
    );
  });
});

describe('ingest · 增量与坏输入', () => {
  it('报告内容变了是 updated，不是新增一条', async () => {
    const root = storeFixture();
    const config = loadConfig(root);
    const pg = new PGlite();
    const client = pgliteClient(pg);
    await migrate(client);
    await syncWorkspace(client, config);

    write(
      join(root, '.workspace', 'reports', '2026-11-01T00-00-00-000Z.json'),
      JSON.stringify({ total: 2, passed: 2, tokens: 1, cases: [] }),
    );
    const second = await syncWorkspace(client, config);
    assert.equal(second.runs.updated, 1);
    assert.equal(second.runs.inserted, 0);
    assert.equal(second.runs.skipped, 1, '没动的那份应该照旧跳过');
  });

  it('不像报告的文件进 invalid；`._*` 这类元数据直接跳过（不进 invalid）', async () => {
    const root = storeFixture();
    write(join(root, '.workspace', 'reports', 'zzz-not-a-report.json'), JSON.stringify({ hi: 1 }));
    // macOS 的 AppleDouble：二进制元数据却带 .json 后缀。跳过它，不是报"坏了"
    write(join(root, '.workspace', 'reports', '._2026-11-01T00-00-00-000Z.json'), '\x00\x05\x16');

    const config = loadConfig(root);
    const client = pgliteClient(new PGlite());
    await migrate(client);
    const report = await syncWorkspace(client, config);

    assert.deepEqual(
      report.invalid.map((i) => i.name),
      ['zzz-not-a-report.json'],
    );
    assert.equal(report.runs.inserted, 2, '元数据文件不该被当成第三份报告');
  });

  it('预算窗口坏了或缺 startedAt 时记 absent，绝不写一个 0 进库', async () => {
    const client = pgliteClient(new PGlite());
    await migrate(client);

    const broken = loadConfig(storeFixture());
    write(join(broken.root, '.workspace', 'rsi', 'spend.json'), '{ 这不是 json');
    assert.equal((await syncWorkspace(client, broken)).spend, 'absent');

    const half = loadConfig(storeFixture());
    write(join(half.root, '.workspace', 'rsi', 'spend.json'), JSON.stringify({ usd: 1 }));
    assert.equal((await syncWorkspace(client, half)).spend, 'absent');
  });
});

describe('openReadStore · 不降级', () => {
  it('没配库就是文件后端，配了库连不上就抛（不退回去）', async () => {
    const root = bareProject();
    const config = loadConfig(root);
    const file = await openReadStore(config);
    assert.equal(file.store.backend, 'file');
    assert.equal(file.url, undefined);
    await file.close();

    // 配了但连不上：必须抛，不能"悄悄退回文件后端"——那会端出一块空面板
    const saved = process.env.HARNESS_TEST_DB;
    try {
      process.env.HARNESS_TEST_DB = 'postgres://u:p@127.0.0.1:1/none';
      const wired = loadConfig(bareProject({ store: { urlEnv: 'HARNESS_TEST_DB' } }));
      await assert.rejects(() => openReadStore(wired));
    } finally {
      if (saved === undefined) delete process.env.HARNESS_TEST_DB;
      else process.env.HARNESS_TEST_DB = saved;
    }
  });

  it('概览在资产目录缺失时也能出（evals 计数是 0 不是崩）', async () => {
    const config = loadConfig(bareProject());
    const store = new FileStore(config);
    const overview = await buildOverview(store, config, {
      running: 'fp',
      onDisk: null,
      drift: null,
    });
    const counts = overview.counts as { evals: number };
    assert.equal(counts.evals, 0);
    // 读不动的资产是 null（不知道），不是 false（"没漂移"）
    assert.equal((overview.assets as { drift: null }).drift, null);
  });
});

describe('FileStore · 账本存活数按"已采纳且没被回滚"算', () => {
  it('同一 kind 同一 proposal 有回滚记录时，采纳那条不再算存活', async () => {
    const root = bareProject();
    const entries = [
      {
        at: Date.UTC(2026, 10, 2, 1, 0, 0),
        proposalId: 'p-keep',
        kind: 'asset',
        status: 'accepted',
        target: 'agent:main',
        reason: 'ok',
        assetsBefore: 'a',
        assetsAfter: 'b',
        before: '',
        after: '',
      },
      {
        at: Date.UTC(2026, 10, 2, 2, 0, 0),
        proposalId: 'p-keep',
        kind: 'asset',
        status: 'rejected',
        reverted: true,
        target: 'agent:main',
        reason: '事后发现问题，回滚',
        assetsBefore: 'b',
        assetsAfter: 'a',
        before: '',
        after: '',
      },
    ];
    write(
      join(root, '.workspace', 'rsi', 'journal.jsonl'),
      `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`,
    );

    const stats = await new FileStore(loadConfig(root)).stats();
    assert.equal(stats.journal, 2);
    assert.equal(stats.liveAccepted, 0, '被回滚的采纳不该继续算"活着"');
  });
});

describe('读轮次 · 元数据文件不算记录（容器部署的第一道坎）', () => {
  it('cycles 目录里的 ._*.json 被跳过，其余照读', () => {
    const root = bareProject();
    write(
      join(root, '.workspace', 'rsi', 'cycles', 'cycle-1.json'),
      JSON.stringify({
        cycleId: 'cycle-1',
        verified: [],
        accepted: [],
        rejected: [],
        proposals: [],
        modes: [],
      }),
    );
    write(join(root, '.workspace', 'rsi', 'cycles', '._cycle-1.json'), '\x00\x05\x16\x07');
    write(join(root, '.workspace', 'rsi', 'cycles', '.DS_Store'), '\x00\x00\x00\x01');

    const records = readCycles(loadConfig(root));
    assert.deepEqual(
      records.map((r) => r.cycleId),
      ['cycle-1'],
    );
  });
});

describe('withClient · 借用连接的 finally 收尾', () => {
  it('连不上时直接抛，不会把一个半开的连接交给回调', async () => {
    // `withClient` 的契约是"回调结束后连接一定被关"。连接都建立不起来时，
    // 正确行为是**不调用回调**、把错误抛出去 —— 而不是先调回调再在 finally 里吞掉。
    let called = false;
    await assert.rejects(() =>
      withClient('postgres://u:p@127.0.0.1:1/none', async () => {
        called = true;
        return 1;
      }),
    );
    assert.equal(called, false);
  });
});
