import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { migrate } from '../../src/store/connect.ts';
import {
  casesFromReport,
  summaryFromReport,
  verifiedFromRawCycle,
} from '../../src/store/normalize.ts';
import {
  bool,
  iso,
  num,
  rowToCase,
  rowToCycle,
  rowToJournal,
  rowToRun,
  rowToVerified,
  str,
} from '../../src/store/rows.ts';
import { MIGRATIONS } from '../../src/store/schema.ts';
import { splitStatements } from '../../src/store/sql-split.ts';

/**
 * 字段收敛（`rows.ts`）与历史格式宽容度（`normalize.ts`）的测试。
 *
 * 这两处的共同点是"**缺值不许变成 0**"：`cost_usd` 缺了是"不知道花了多少"，
 * 不是"没花钱"。所以断言的重点不是"能读出数"，而是"读不出时返回 null 而不是 0"，
 * 以及 numeric/bigint 以字符串形态回来的那条路（PG 的 `numeric` 一定是字符串）。
 */

describe('字段收敛', () => {
  it('num：字符串数字、空串、NaN、Infinity', () => {
    assert.equal(num('12.5'), 12.5); // PG 的 numeric 走这条
    assert.equal(num('  7 '), 7);
    assert.equal(num(''), null);
    assert.equal(num('  '), null);
    assert.equal(num('abc'), null);
    assert.equal(num(Number.NaN), null);
    assert.equal(num(Number.POSITIVE_INFINITY), null);
    assert.equal(num(null), null);
    assert.equal(num(undefined), null);
    assert.equal(num(0), 0); // 0 是合法的读数，不能和 null 混
  });

  it('bool：两种驱动的 t/true/1 都认', () => {
    for (const v of [true, 't', 'true', 1, '1']) assert.equal(bool(v), true);
    for (const v of [false, 'f', 'false', 0, '0', null, undefined, 'yes'])
      assert.equal(bool(v), false);
  });

  it('iso：Date、字符串、脏值', () => {
    assert.equal(iso(new Date('2026-11-02T01:00:00.000Z')), '2026-11-02T01:00:00.000Z');
    assert.equal(iso('2026-11-02T01:00:00Z'), '2026-11-02T01:00:00.000Z');
    assert.equal(iso(new Date('不是日期')), null);
    assert.equal(iso('不是日期'), null);
    assert.equal(iso(''), null);
    assert.equal(iso(undefined), null);
  });

  it('str 只认字符串', () => {
    assert.equal(str('x'), 'x');
    assert.equal(str(1), undefined);
    assert.equal(str(null), undefined);
  });
});

describe('行 → 读数', () => {
  it('报告行：缺 finished_at 时退到 ingested_at，缺 pass_rate 时按分数算', () => {
    const run = rowToRun({
      name: 'a.json',
      total: '4',
      passed: '3',
      tokens: '1e3',
      ingested_at: new Date('2026-11-02T00:00:00Z'),
    });
    assert.equal(run.total, 4);
    assert.equal(run.passed, 3);
    assert.equal(run.passRate, 0.75);
    assert.equal(run.tokens, 1000);
    assert.equal(run.finishedAt, '2026-11-02T00:00:00.000Z');
    assert.equal(run.costUsd, null, '没有成本列 = 不知道，不是 0');
    assert.equal(run.costKnown, false);
    assert.equal(run.schemaVersion, 1);
    assert.equal(run.source, 'postgres');
  });

  it('报告行：total 为 0 时通过率是 0 而不是 NaN', () => {
    assert.equal(rowToRun({ name: 'x', total: 0, passed: 0 }).passRate, 0);
    // 空对象也不该炸：路由层可能拿到一行 null
    assert.equal(rowToRun(null).name, '');
  });

  it('用例行：数组列原样带出，null 列不出现在结果里', () => {
    const c = rowToCase({
      name: 'case-a',
      passed: 't',
      tokens: 10,
      iterations: 2,
      failures: ['断言 1 挂了', 42, '断言 2 挂了'],
      skills: ['billing', null],
      samples: '2',
      passed_samples: '1',
    });
    assert.equal(c.passed, true);
    assert.deepEqual(c.failures, ['断言 1 挂了', '断言 2 挂了']);
    assert.deepEqual(c.skills, ['billing']);
    assert.equal(c.samples, 2);
    assert.equal(c.passedSamples, 1);
    // 没有的字段是"缺席"，不是 undefined 值 —— JSON 里两者长得一样但合并语义不同
    assert.equal('stopReason' in c, false);
  });

  it('轮次行：accepted_count 缺席时用采纳 id 的个数', () => {
    const cyc = rowToCycle({ cycle_id: 'c1', accepted_ids: ['p1', 'p2'], accepted_count: null });
    assert.equal(cyc.accepted, 2);
    assert.deepEqual(cyc.acceptedIds, ['p1', 'p2']);
    assert.equal(cyc.tokens, undefined);
  });

  it('验证行：基线/候选缺一半时为 null，门拒绝原因空串不编', () => {
    const ok = rowToVerified({
      proposal_id: 'p1',
      baseline_passed: 1,
      baseline_total: 2,
      after_passed: 2,
      after_total: 2,
      adopted: 't',
      gate_reason: '',
    });
    assert.deepEqual(ok.baseline, { passed: 1, total: 2 });
    assert.deepEqual(ok.after, { passed: 2, total: 2 });
    assert.equal(ok.adopted, true);
    assert.equal('gateReason' in ok, false, '空串不该变成一条"通过"的理由');

    const half = rowToVerified({ proposal_id: 'p2', baseline_passed: 1 });
    assert.equal(half.baseline, null);
    assert.equal(half.after, null);
  });

  it('账本行：时间戳两种形态都收敛到毫秒数', () => {
    const a = rowToJournal({ seq: 1, at: new Date('2026-11-02T01:00:00Z'), status: 'rejected' });
    const b = rowToJournal({ seq: 1, at: '2026-11-02T01:00:00Z', status: 'rejected' });
    assert.equal(a.at, b.at);
    assert.equal(a.status, 'rejected');
    assert.equal(rowToJournal({ status: '怪值' }).status, 'accepted', '未知状态按未拒绝处理');
    assert.equal(rowToJournal({ at: '不是日期' }).at, 0);
  });
});

describe('历史格式宽容度', () => {
  it('报告摘要：没有 schemaVersion 按 1 读，成本只认 costKnown', () => {
    const s = summaryFromReport(
      'x.json',
      { total: 2, passed: 1, costUsd: 0.5 },
      '2026-11-02T00:00:00Z',
    );
    assert.equal(s.schemaVersion, 1);
    assert.equal(s.costUsd, null, '写了金额但没标 costKnown —— 仍然按"不知道"处理');
    assert.equal(s.finishedAt, '2026-11-02T00:00:00Z');
    assert.equal(s.passRate, 0.5);
  });

  it('用例：早期字段名 ok 等价于 passed，单数 failure 折成数组', () => {
    const cases = casesFromReport({
      cases: [
        { name: 'a', ok: true, failure: '挂了' },
        { name: 'b', passed: true, failures: [] },
      ],
    });
    assert.equal(cases[0]?.passed, true);
    assert.deepEqual(cases[0]?.failures, ['挂了']);
    assert.equal(cases[1]?.failures, undefined, '空数组不该变成"有一条空失败原因"');
  });

  it('轮次验证：采纳与否来自顶层 accepted，不来自单条记录', () => {
    const rows = verifiedFromRawCycle(
      {
        verified: [
          {
            proposal: {
              id: 'p1',
              patch: { target: 'agent:main' },
              manifest: { prediction: '应该更好' },
            },
            baseline: { passed: 1, total: 2 },
            candidate: { passed: 2, total: 2 },
            accepted: true, // 诱饵：这个字段在读侧不参与判定
          },
          { proposal: { id: 'p2' }, gate: { reason: 'token 涨了' } },
        ],
      },
      new Set(['p1']),
    );
    assert.equal(rows[0]?.adopted, true);
    assert.equal(rows[0]?.prediction, '应该更好');
    assert.equal(rows[1]?.adopted, false);
    assert.equal(rows[1]?.gateReason, 'token 涨了');
    assert.equal(rows[1]?.baseline, null);
  });
});

describe('迁移语句拆分', () => {
  it('字符串字面量、行注释、块注释、$$ 函数体里的分号不算边界', () => {
    assert.equal(splitStatements("select ';'").length, 1);
    assert.equal(splitStatements('-- 注释里；有分号\nselect 1').length, 1);
    assert.equal(splitStatements('/* 块里；有分号 */ select 1').length, 1);
    assert.equal(
      splitStatements(
        'create function f() returns int as $$ begin; return 1; end; $$ language plpgsql',
      ).length,
      1,
    );
    assert.equal(splitStatements('select 1; select 2;').length, 2);
  });

  it('空串与纯注释不产出语句', () => {
    assert.deepEqual(splitStatements(''), []);
    assert.deepEqual(splitStatements('   \n  '), []);
    assert.deepEqual(splitStatements('-- 只有注释'), []);
  });
});

describe('连接与迁移的失败形态', () => {
  /** 只实现 query 的最小客户端；用它精确控制"第几次调用抛什么" */
  function fakeClient(behaviour: (call: number) => unknown): {
    client: { query(text: string, params?: unknown[]): Promise<{ rows: readonly unknown[] }> };
    calls: number[];
  } {
    const calls: number[] = [];
    return {
      calls,
      client: {
        async query() {
          calls.push(1);
          const r = behaviour(calls.length);
          if (r instanceof Error) throw r;
          return { rows: (r as readonly unknown[]) ?? [] };
        },
      },
    };
  }

  it('连不上时报 store.unavailable 并带上原始错误码，不是裸 ECONNREFUSED', async () => {
    const err = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), {
      code: 'ECONNREFUSED',
    });
    const { client } = fakeClient(() => err);
    await assert.rejects(
      () => migrate(client),
      (e: unknown) => {
        const wrapped = e as { code?: string; message?: string };
        assert.equal(wrapped.code, 'store.unavailable');
        assert.match(String(wrapped.message), /ECONNREFUSED/);
        return true;
      },
    );
  });

  it('并发建表的竞态码会重试，非竞态码不重试', async () => {
    const race = Object.assign(new Error('relation already exists'), { code: '42P07' });
    // 前两次撞竞态，第三次成功 —— 这是"两个副本同时首启"的真实形态
    const retrying = fakeClient((call) => (call <= 2 ? race : []));
    const out = await migrate(retrying.client);
    assert.deepEqual(
      out.applied,
      MIGRATIONS.map((m) => m.version),
    );
    assert.ok(retrying.calls.length > 3, '撞了竞态就该重试，而不是直接失败');

    // ECONNREFUSED 不是竞态：重试只会把一次故障拖成三次超时
    const broken = fakeClient(() => Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
    await assert.rejects(() => migrate(broken.client));
    assert.equal(broken.calls.length, 1, '非竞态码必须只试一次');
  });
});
