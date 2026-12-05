/**
 * 「这次运行没跑成」在判定里的分量 —— 两处：分母与结论。
 *
 * 起因是一条真机读数：warehouse 那一轮 `+16.7pt` 的效应，与「一条采样超时」
 * 在同一量级（一条用例 3 次采样里崩 1 次就是 −33pt）。也就是说，**同一个数字
 * 既可能是提案的功劳，也可能是一次网关抖动** —— 而此前的门把两者都算进分母，
 * 于是「端点挂了」被读成「模型答错了」，并在 RSI 里产出改提示词的提案。
 *
 * 三条断言：崩掉的采样不进分母（`sampleTotals` / `sampleView`）、不进「修好」的
 * 分子（`solidlyFixed`）、也不进「退步」的名单（`regressedCases`）。第四条是
 * 反向的：一条用例**一次都没跑成**时不许给结论 —— 那是没有读数，不是失败。
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gate } from '../../src/evals/gate/gate.ts';
import { significance } from '../../src/evals/gate/significance.ts';
import { summarize } from '../../src/evals/report/report.ts';
import { brokenSamplesOf, isBrokenStopReason, validSamplesOf } from '../../src/evals/run/broken.ts';
import { aggregateSamples } from '../../src/evals/run/sample.ts';
import type { CaseResult, EvalCase, EvalReport, StopReason } from '../../src/evals/types.ts';

/** 一次采样：`threw` 就是「机器没交付结果」，其余是跑成的 */
function one(name: string, passed: boolean, stopReason: StopReason = 'end_turn'): CaseResult {
  return {
    name,
    task: '任务原文',
    passed,
    failures: passed ? [] : ['正文缺少 "结论"'],
    tokens: 10,
    costUsd: 0.01,
    iterations: 1,
    durationMs: 10,
    stopReason,
    excerpt: 'x',
    skills: [],
    subagents: [],
  };
}

/**
 * 一条重复采样之后的用例。
 *
 * `passed` 按 `sample.ts` 的过半口径算（分母是**发起了几次**，不是跑成了几次）——
 * 这是被测对象本来的语义，不能让测试替它改口径。
 */
function sampled(name: string, n: number, passed: number, broken = 0): CaseResult {
  return {
    name,
    task: '任务原文',
    passed: passed * 2 >= n,
    failures: passed === n ? [] : ['正文缺少 "结论"'],
    samples: n,
    passedSamples: passed,
    brokenSamples: broken,
    tokens: 10,
    costUsd: 0.01,
    iterations: 1,
    durationMs: 10,
    stopReason: broken > 0 ? 'threw' : 'end_turn',
    excerpt: 'x',
    skills: [],
    subagents: [],
  };
}

function report(cases: readonly CaseResult[]): EvalReport {
  return summarize(cases, 'A', 'main@1');
}

const CASE: EvalCase = {
  name: 'a',
  task: '任务原文',
  expect: {},
  path: 'evals/a.md',
};

describe('崩掉的采样：判据只有一个', () => {
  it('只认三个收尾原因，不认失败文案', () => {
    assert.equal(isBrokenStopReason('error'), true);
    assert.equal(isBrokenStopReason('threw'), true);
    assert.equal(isBrokenStopReason('timeout'), true);
    // 这些是「跑成了的一次运行」，修法可能落在资产上，不该在这里被豁免
    assert.equal(isBrokenStopReason('end_turn'), false);
    assert.equal(isBrokenStopReason('aborted'), false);
    assert.equal(isBrokenStopReason('suspended'), false);
    assert.equal(isBrokenStopReason('refusal'), false);
    assert.equal(isBrokenStopReason(undefined), false);
  });

  it('缺席的三义：单次采样按收尾原因、老的多采样报告按 0', () => {
    // 单次采样（没有 `samples`）：`stopReason` 就是那唯一一次的读数
    assert.equal(brokenSamplesOf(one('a', false, 'error')), 1);
    assert.equal(brokenSamplesOf(one('a', true)), 0);
    assert.equal(validSamplesOf(one('a', false, 'error')), 0);
    // 老的多采样报告：只记了代表样本，推不出崩了几次 —— 猜一个数会让同一份历史
    // 报告在新旧两版 harness 上得出不同的通过率
    const old = { ...sampled('a', 3, 2), brokenSamples: undefined, stopReason: 'threw' as const };
    assert.equal(brokenSamplesOf(old), 0);
    assert.equal(validSamplesOf(old), 3);
    // 新报告：字段说了算，`0` 是「确认一次都没崩」
    assert.equal(brokenSamplesOf(sampled('a', 3, 3, 0)), 0);
    assert.equal(validSamplesOf(sampled('a', 3, 2, 1)), 2);
    // 坏数据（崩的次数比采样数还多）夹住，别让通过率超过 1
    assert.equal(brokenSamplesOf({ ...sampled('a', 2, 1), brokenSamples: 9 }), 2);
  });

  it('采样聚合把崩掉的次数记下来（`passedSamples` 说不清这件事）', () => {
    const agg = aggregateSamples(CASE, [one('a', true), one('a', false, 'threw'), one('a', true)]);
    assert.equal(agg.samples, 3);
    assert.equal(agg.passedSamples, 2);
    assert.equal(agg.brokenSamples, 1);
    assert.equal(agg.passed, true, '过半仍然算过 —— 聚合口径不改');
  });
});

describe('门：崩掉的采样不进分母', () => {
  it('候选 1 次崩掉 ⇒ 分母 2 而不是 3，通过率没有下降', () => {
    const base = report([sampled('a', 3, 3)]);
    const cand = report([sampled('a', 3, 2, 1)]);
    const g = gate(base, cand);
    assert.equal(g.code, 'pass');
    assert.equal(g.passRateDelta, 0, '2/2 对 3/3 是同一把尺子');
    // 排除这件事必须说出来：4/4 与 9/9 不是一回事
    assert.match(g.reason, /候选 1 次采样没跑起来/);
    assert.match(g.reason, /已从通过率的分母里排除/);
  });

  it('候选用例 1 次过、2 次崩 ⇒ 不是退步；但分母只剩 1 这件事必须说出来', () => {
    // 直接读 `passed`（3 次里 1 过 ⇒ false）会得到「候选把 a 改坏了」—— 一个具体
    // 但不成立的结论：那两次是机器没交付结果，不是答错了
    const base = report([sampled('a', 3, 3)]);
    const cand = report([sampled('a', 3, 1, 2)]);
    const g = gate(base, cand);
    assert.equal(g.code, 'pass');
    assert.deepEqual(g.regressedCases, []);
    assert.equal(g.passRateDelta, 0);
    // 而「只凭一次观测就通过」不能静默：结论里带着崩掉的次数
    assert.match(g.reason, /候选 2 次采样没跑起来/);
    assert.match(g.reason, /只代表「真跑成的那些」/);
  });

  it('崩掉的采样不算「修好」，也不算「退步」', () => {
    const base = report([sampled('a', 3, 3), sampled('b', 3, 0)]);
    // b：2 次过、1 次崩 —— 有效 2/2 全过，这才是「稳稳修好」
    const cand = report([sampled('a', 3, 3), sampled('b', 3, 2, 1)]);
    const g = gate(base, cand);
    assert.deepEqual(g.fixedCases, ['b']);
    assert.deepEqual(g.regressedCases, []);
  });

  it('一次都没跑成的用例不给结论（不是失败，是没有读数）', () => {
    const base = report([sampled('a', 3, 3)]);
    const cand = report([sampled('a', 3, 0, 3)]);
    const g = gate(base, cand);
    assert.equal(g.ok, false);
    assert.equal(g.code, 'not_comparable');
    assert.match(g.reason, /所有采样都没跑起来/);
    assert.match(g.reason, /没有读数/);
    // 拒绝结论自己也不能带一条假回归
    assert.deepEqual(g.regressedCases, []);
  });

  it('Fisher 用有效样本数：候选崩掉一半之后，同一个差值不再显著', () => {
    const base = report([sampled('a', 3, 3)]);
    const cand = report([sampled('a', 3, 1, 2)]);
    const sig = significance(base, cand);
    assert.ok(sig !== undefined);
    assert.equal(sig.baseRate, '3/3');
    assert.equal(sig.candRate, '1/1');
    assert.equal(sig.significant, false);
    assert.ok(sig.p > 0.05, `p=${sig.p} 不该被判显著`);
  });

  it('老报告（没有逐样本结构）行为不变', () => {
    // 一次 `error` 在单次采样的报告里就是它全部的读数 —— 判成「无从比较」会让
    // 每一份历史报告都无法比对
    const base = report([one('a', true)]);
    const cand = report([one('a', false, 'error')]);
    const g = gate(base, cand);
    assert.equal(g.code, 'case_regression');
  });
});
