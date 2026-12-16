import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { pairedRatioBootstrap } from '../../src/evals/gate/bootstrap.ts';
import { gate } from '../../src/evals/gate/gate.ts';
import { summarize } from '../../src/evals/report/report.ts';
import type { CaseResult, EvalReport } from '../../src/evals/types.ts';

/**
 * 连续指标（成本 / token）的配对 bootstrap：
 * - 便宜/贵是「用例作配对单元」的重采样，一条话痨用例的波动不该否决整条提案；
 * - 每条用例一起变贵（系统性）才否决；
 * - 用例不足 3 条时不做推断，退回点估计（与 MIN_SIGNIFICANCE_SAMPLES 同一条口径）。
 */
function reportWith(tokens: readonly number[], costUsd?: readonly number[]): EvalReport {
  const cases: CaseResult[] = tokens.map((t, i) => ({
    name: `c${i}`,
    task: '做点事',
    passed: true,
    failures: [],
    tokens: t,
    costUsd: costUsd?.[i],
    iterations: 1,
    durationMs: 50,
    stopReason: 'end_turn',
    excerpt: '',
    traceId: 'tr',
    skills: [],
    subagents: [],
  }));
  return summarize(cases, 'A', 'main@1');
}

const repeat = (n: number, v: number): number[] => Array.from({ length: n }, () => v);

describe('配对 bootstrap（比值）', () => {
  it('每条用例都翻倍 ⇒ ratio=2、p 极小、区间收在 2 附近', () => {
    const pairs = repeat(6, 1).map(() => ({ base: 100, cand: 200 }));
    const b = pairedRatioBootstrap(pairs);
    assert.equal(b.cases, 6);
    assert.equal(b.ratio, 2);
    assert.equal(b.p, 1 / 4001);
    assert.ok(b.low >= 1.999 && b.high <= 2.001);
  });

  it('一条用例暴涨、其余不动 ⇒ 点估计涨了很多但 bootstrap 不显著', () => {
    const pairs = [{ base: 100, cand: 400 }, ...repeat(5, 0).map(() => ({ base: 100, cand: 100 }))];
    const b = pairedRatioBootstrap(pairs);
    assert.ok(Math.abs(b.ratio - 1.5) < 1e-9);
    assert.ok(b.p > 0.05, `一条离群用例不该显著，实际 p=${b.p}`);
    assert.ok(b.low <= 1, '95% 区间应覆盖 1（重采样常抽不到那条离群用例）');
  });

  it('固定种子：同一份数据两次结果完全一致', () => {
    const pairs = [1.1, 1.4, 0.9, 1.2, 1.05].map((x) => ({ base: 100, cand: 100 * x }));
    assert.deepEqual(pairedRatioBootstrap(pairs), pairedRatioBootstrap(pairs));
  });
});

describe('成本 / token 门接配对 bootstrap', () => {
  it('6 条用例每条都涨 20% ⇒ token_regression（系统性变贵）', () => {
    const base = reportWith(repeat(6, 100));
    const cand = reportWith(repeat(6, 120));
    const g = gate(base, cand);
    assert.equal(g.ok, false);
    assert.equal(g.code, 'token_regression');
    assert.match(g.reason, /配对 bootstrap p=/);
  });

  it('6 条里只有一条涨 4 倍（总 token +50%）⇒ 不显著，放行并单独标 code', () => {
    const base = reportWith(repeat(6, 100));
    const cand = reportWith([500, ...repeat(5, 100)]);
    const g = gate(base, cand);
    assert.equal(g.ok, true);
    assert.equal(g.code, 'token_regression_not_significant');
    assert.match(g.reason, /通过率没变/);
    assert.match(g.reason, /配对 bootstrap p=/);
    assert.match(g.reason, /用例波动范围内/);
  });

  it('只有 2 条用例 ⇒ 不做 bootstrap，退回点估计否决（没样本就别谈噪声）', () => {
    const base = reportWith(repeat(2, 100));
    const cand = reportWith(repeat(2, 150));
    const g = gate(base, cand);
    assert.equal(g.ok, false);
    assert.equal(g.code, 'token_regression');
  });

  it('成本同形：6 条一致涨 25% 否决；一条离群放行（cost_regression_not_significant）', () => {
    const base = reportWith(repeat(6, 100), repeat(6, 0.01));
    const uni = gate(base, reportWith(repeat(6, 100), repeat(6, 0.0125)));
    assert.equal(uni.code, 'cost_regression');
    assert.equal(uni.ok, false);
    const outlier = gate(base, reportWith(repeat(6, 100), [0.05, 0.01, 0.01, 0.01, 0.01, 0.01]));
    assert.equal(outlier.ok, true);
    assert.equal(outlier.code, 'cost_regression_not_significant');
    assert.match(outlier.reason, /成本 涨了/);
  });
});
