import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { call, makeProject, serve } from './control-helpers.ts';

/** 人工标注（判官校准样本）：列样本 / 校验 / 指纹乐观锁 / 门槛与最近一致率 */
const entry = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  rubric: 'rubrics/tone.md',
  task: '打个招呼',
  output: '你好，很高兴见到你',
  passes: true,
  ...over,
});

describe('操作面 /api/judge-gold', () => {
  it('GET：文件不存在时给空样本与门槛；列出可用的评分清单', async () => {
    const s = await serve(makeProject());
    try {
      const r = await call(s.base, 'GET', '/api/judge-gold');
      assert.equal(r.status, 200);
      assert.equal(r.body.file, 'evals/judge-gold.json');
      assert.equal(r.body.exists, false);
      assert.equal(r.body.fingerprint, null);
      assert.deepEqual(r.body.entries, []);
      const rubrics = r.body.rubrics as Array<{ path: string; title: string; checks: string[] }>;
      assert.deepEqual(
        rubrics.map((x) => x.path),
        ['rubrics/tone.md'],
      );
      assert.equal(rubrics[0]?.title, '语气');
      assert.deepEqual(rubrics[0]?.checks, ['是否礼貌', '是否简洁']);
      const cal = r.body.calibration as Record<string, unknown>;
      assert.equal(cal.entries, 0);
      assert.equal(cal.minEntries, 8);
      assert.equal(cal.minAgreement, 0.85);
      assert.equal(cal.enoughEntries, false);
      assert.equal(cal.latest, null);
    } finally {
      await s.close();
    }
  });

  it('PUT：逐条校验（rubric 越界/不可读、passes 非布尔、空字段都给 400）', async () => {
    const s = await serve(makeProject());
    try {
      const cases: Array<[unknown, RegExp]> = [
        [{ fingerprint: null, entries: 'x' }, /entries 必须是数组/],
        [{ fingerprint: null, entries: [entry({ rubric: '../agents/main.md' })] }, /rubric/],
        [
          { fingerprint: null, entries: [entry({ rubric: 'rubrics/missing.md' })] },
          /rubric 不可用/,
        ],
        [{ fingerprint: null, entries: [entry({ rubric: 'evals/a.md' })] }, /rubric 不可用/],
        [{ fingerprint: null, entries: [entry({ passes: 'yes' })] }, /passes/],
        [{ fingerprint: null, entries: [entry({ task: '  ' })] }, /task/],
        [{ fingerprint: null, entries: [entry({ output: '' })] }, /output/],
        [{ fingerprint: 'nope', entries: [] }, /已被改过/],
      ];
      for (const [body, pattern] of cases) {
        const r = await call(s.base, 'PUT', '/api/judge-gold', { body });
        assert.ok(r.status === 400 || r.status === 409, `期望 400/409，收到 ${r.status}`);
        assert.match(String(r.body.error), pattern);
      }
    } finally {
      await s.close();
    }
  });

  it('PUT：首次用 null 指纹保存；旧指纹再提交 409；带新指纹追加能过 8 条门槛', async () => {
    const s = await serve(makeProject());
    try {
      const first = await call(s.base, 'PUT', '/api/judge-gold', {
        body: { fingerprint: null, entries: [entry()] },
      });
      assert.equal(first.status, 200);
      assert.equal(first.body.changed, 1);
      const view1 = first.body.view as {
        exists: boolean;
        fingerprint: string;
        entries: unknown[];
        calibration: { entries: number; enoughEntries: boolean };
      };
      assert.equal(view1.exists, true);
      assert.equal(view1.entries.length, 1);
      assert.equal(view1.calibration.entries, 1);
      assert.equal(view1.calibration.enoughEntries, false);

      // 并发：拿旧指纹（或 null）提交不能覆盖
      const stale = await call(s.base, 'PUT', '/api/judge-gold', {
        body: { fingerprint: null, entries: [entry({ passes: false })] },
      });
      assert.equal(stale.status, 409);
      assert.equal(stale.body.code, 'control.conflict');

      const eight = Array.from({ length: 8 }, (_, i) => entry({ task: `任务 ${i}` }));
      const second = await call(s.base, 'PUT', '/api/judge-gold', {
        body: { fingerprint: view1.fingerprint, entries: eight },
      });
      assert.equal(second.status, 200);
      const view2 = second.body.view as {
        calibration: { entries: number; enoughEntries: boolean };
        entries: Array<{ task: string }>;
      };
      assert.equal(view2.entries.length, 8);
      assert.equal(view2.calibration.entries, 8);
      assert.equal(view2.calibration.enoughEntries, true);
      assert.equal(view2.entries[7]?.task, '任务 7');
    } finally {
      await s.close();
    }
  });

  it('GET：最近一致率来自最近一份带 judgeCalibration 的报告', async () => {
    const root = makeProject();
    const reports = join(root, '.workspace', 'reports');
    mkdirSync(reports, { recursive: true });
    writeFileSync(
      join(reports, 'run-cal.json'),
      JSON.stringify({
        schemaVersion: 2,
        total: 1,
        passed: 1,
        passRate: 1,
        tokens: 10,
        costUsd: 0,
        costKnown: true,
        cases: [],
        assetFingerprint: 'abc',
        agent: 'main',
        finishedAt: '2026-11-28T00:00:00.000Z',
        judgeCalibration: {
          model: 'judge-m',
          entries: 8,
          agreement: 0.9,
          rubrics: ['rubrics/tone.md'],
        },
      }),
      'utf8',
    );
    const s = await serve(root);
    try {
      const r = await call(s.base, 'GET', '/api/judge-gold');
      assert.equal(r.status, 200);
      const cal = r.body.calibration as {
        latest: {
          model: string;
          entries: number;
          agreement: number;
          rubrics: string[];
          report: string;
          at: string;
        };
      };
      assert.equal(cal.latest.model, 'judge-m');
      assert.equal(cal.latest.entries, 8);
      assert.equal(cal.latest.agreement, 0.9);
      assert.deepEqual(cal.latest.rubrics, ['rubrics/tone.md']);
      assert.equal(cal.latest.report, 'run-cal.json');
      assert.equal(cal.latest.at, '2026-11-28T00:00:00.000Z');
    } finally {
      await s.close();
    }
  });
});
