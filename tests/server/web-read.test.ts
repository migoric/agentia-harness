import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { discoverAssets } from '../../src/assets/discover.ts';
import { loadConfig } from '../../src/config/index.ts';
import { startServer } from '../../src/server/serve.ts';
import { cleanupFixtures, storeFixture } from '../helpers/store-fixture.ts';

/**
 * 新版只读接口（`/api/overview`、`/api/trend`、`/api/compare`）与查询参数。
 *
 * 走真 HTTP（`port: 0` 让内核分配）而不是直接调 handler：这些接口的价值有一半在
 * **查询串的语义**（`?limit` 越界、`?a=&b=` 缺一半、报告名的路径穿越），而这一半
 * 只有经过真实 URL 解析才测得到。
 */

after(() => cleanupFixtures());

async function withServer<T>(fn: (base: string) => Promise<T>): Promise<T> {
  const config = loadConfig(storeFixture());
  const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
  const server = await startServer({ config, assets, port: 0 });
  try {
    return await fn(`http://127.0.0.1:${server.port}`);
  } finally {
    await server.close();
  }
}

async function get(base: string, path: string): Promise<{ status: number; json: unknown }> {
  const res = await fetch(base + path);
  const body = await res.text();
  return { status: res.status, json: body === '' ? null : (JSON.parse(body) as unknown) };
}

describe('只读接口 · 概览', () => {
  it('一次取齐：工作区、资产、计数、最近一次与最近一轮、队列', async () => {
    await withServer(async (base) => {
      const { status, json } = await get(base, '/api/overview');
      assert.equal(status, 200);
      const o = json as {
        workspace: { key: string; backend: string };
        counts: Record<string, number>;
        lastRun: { name: string } | null;
        lastCycle: { cycleId: string } | null;
        queue: { running: boolean; queued: number; maxQueue: number };
        assets: { running: string; drift: boolean | null };
        caseAudit: { total: number; hard: number; hardRate: number; verdict: string } | null;
      };
      assert.equal(o.workspace.backend, 'file');
      assert.equal(o.counts.reports, 2);
      assert.equal(o.counts.cycles, 1);
      assert.equal(o.lastRun?.name, '2026-11-02T00-00-00-000Z.json');
      assert.equal(o.lastCycle?.cycleId, 'cycle-1');
      assert.equal(o.queue.running, false);
      assert.equal(o.queue.queued, 0);
      assert.equal(o.queue.maxQueue, 8);
      // 概览是"此刻"，所以漂移必须现算，不能只回启动时那一份
      assert.equal(typeof o.assets.drift, 'boolean');
      // 判据强度盘点挂在概览上：夹具里的 evals 不是可加载的用例文件时是 null，
      // 可加载时必须有可用的形状（total/hard/hardRate/verdict）
      assert.ok(o.caseAudit === null || typeof o.caseAudit.total === 'number');
      if (o.caseAudit !== null) {
        assert.equal(typeof o.caseAudit.hardRate, 'number');
        assert.equal(typeof o.caseAudit.verdict, 'string');
      }
    });
  });

  it('老接口 /api/workspace 的形状保留（有人拿它做监控）', async () => {
    await withServer(async (base) => {
      const { json } = await get(base, '/api/workspace');
      const o = json as { counts: Record<string, number>; assets: string };
      // 老形状：assets 是**字符串**，新接口是对象。两套并存是刻意的
      assert.equal(typeof o.assets, 'string');
      assert.equal(o.counts.reports, 2);
    });
  });
});

describe('只读接口 · 趋势与对比', () => {
  it('趋势按时间正序并把 limit 收进合法范围', async () => {
    await withServer(async (base) => {
      const { json } = await get(base, '/api/trend?limit=1');
      const points = (json as { points: { passRate: number }[] }).points;
      assert.equal(points.length, 1);
      // 取 1 个点要的是**最近**的那个（图上右端），不是最早那个
      assert.equal(points[0]?.passRate, 1);

      const bad = await get(base, '/api/trend?limit=abc');
      assert.equal(bad.status, 200, '参数不是数字时退回缺省值，不报 500');
    });
  });

  it('对比缺省是「旧的当基准、新的当候选」', async () => {
    await withServer(async (base) => {
      const { json } = await get(base, '/api/compare');
      const o = json as {
        a: { name: string; passRate: number };
        b: { name: string };
        changed: number;
      };
      assert.equal(o.a.name, '2026-11-01T00-00-00-000Z.json');
      assert.equal(o.b.name, '2026-11-02T00-00-00-000Z.json');
      assert.equal(o.a.passRate, 0.5);
      assert.equal(o.changed, 1, 'case-b 从失败变通过，另外一条两边都过');
    });
  });

  it('显式指定 a/b；只给一个时另一个按"最近且不同"补齐', async () => {
    await withServer(async (base) => {
      const both = await get(
        base,
        '/api/compare?a=2026-11-02T00-00-00-000Z.json&b=2026-11-01T00-00-00-000Z.json',
      );
      const o = both.json as { a: { name: string }; b: { name: string }; changed: number };
      assert.equal(o.a.name, '2026-11-02T00-00-00-000Z.json');
      assert.equal(o.b.name, '2026-11-01T00-00-00-000Z.json');
      // 方向反了，结论就反了：同一条用例从"变好"变成"变差"
      assert.equal(o.changed, 1);

      const onlyA = await get(base, '/api/compare?a=2026-11-01T00-00-00-000Z.json');
      const o2 = onlyA.json as { b: { name: string } };
      assert.equal(o2.b.name, '2026-11-02T00-00-00-000Z.json');
    });
  });

  it('对比里有一份读不出来时给 404 并说清是哪一份', async () => {
    await withServer(async (base) => {
      const { status, json } = await get(
        base,
        '/api/compare?a=2026-11-01T00-00-00-000Z.json&b=没有.json',
      );
      assert.equal(status, 404);
      assert.match(String((json as { error: string }).error), /没有\.json/);
    });
  });
});

describe('只读接口 · 列表与详情', () => {
  it('报告列表支持筛选与分页，坏名字给 400 而不是 404', async () => {
    await withServer(async (base) => {
      assert.equal(
        ((await get(base, '/api/reports?onlyFailed=1')).json as { total: number }).total,
        1,
      );
      assert.equal(((await get(base, '/api/reports?q=11-02')).json as { total: number }).total, 1);
      assert.equal(
        ((await get(base, '/api/reports?limit=1&offset=1')).json as { reports: unknown[] }).reports
          .length,
        1,
      );

      // 不存在（但名字合法）⇒ 404；名字不合法（中文/路径分隔符）⇒ 400。
      // 这个区分很实用：前者是"删了"，后者是"你的 URL 拼错了"
      assert.equal((await get(base, '/api/reports/missing.json')).status, 404);
      assert.equal((await get(base, '/api/reports/中文名.json')).status, 400);
      // 路径穿越是"你的请求不合法"，不是"这里没有这份报告"
      const bad = await get(base, '/api/reports/..%2F..%2Fetc%2Fpasswd.json');
      assert.equal(bad.status, 400);
    });
  });

  it('轮次详情带逐条验证与采纳标记', async () => {
    await withServer(async (base) => {
      const list = (await get(base, '/api/rsi/cycles')).json as { cycles: { cycleId: string }[] };
      const id = list.cycles[0]?.cycleId;
      assert.equal(id, 'cycle-1');
      const detail = (await get(base, `/api/rsi/cycles/${id}`)).json as {
        cycle: { verifiedDetail: { proposalId: string; adopted: boolean }[] };
      };
      assert.equal(detail.cycle.verifiedDetail.length, 2);
      assert.equal(
        detail.cycle.verifiedDetail.find((v) => v.proposalId === 'p-keep')?.adopted,
        true,
      );
      assert.equal((await get(base, '/api/rsi/cycles/没这一轮')).status, 404);
    });
  });

  it('账本按结论与类型筛，计数跟着筛选走', async () => {
    await withServer(async (base) => {
      const all = (await get(base, '/api/rsi/journal?limit=10')).json as { total: number };
      assert.equal(all.total, 2);
      const rejected = (await get(base, '/api/rsi/journal?status=rejected')).json as {
        total: number;
        entries: { status: string }[];
      };
      assert.equal(rejected.total, 1);
      assert.equal(rejected.entries[0]?.status, 'rejected');
      const code = (await get(base, '/api/rsi/journal?kind=code')).json as { total: number };
      assert.equal(code.total, 1);
      // 非法枚举值不该 500：按"不筛"处理比炸掉更有用
      assert.equal(
        ((await get(base, '/api/rsi/journal?kind=乱写')).json as { total: number }).total,
        2,
      );
    });
  });
});
