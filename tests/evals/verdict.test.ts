import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gate } from '../../src/evals/gate/gate.ts';
import { summarize } from '../../src/evals/report/report.ts';
import type { CaseResult, EvalReport } from '../../src/evals/types.ts';

function sample(name: string, passed: boolean): CaseResult {
  return {
    name,
    task: '做点事',
    passed,
    failures: passed ? [] : ['正文缺少 "要点"'],
    tokens: 100,
    costUsd: 0.01,
    iterations: 1,
    durationMs: 50,
    stopReason: 'end_turn',
    excerpt: 'x',
    traceId: 'tr',
    skills: [],
    subagents: [],
  };
}

/** 同一份资产、同一份用例集的两份报告：只有结局不同 */
function report(passed: readonly boolean[], names = ['a', 'b']): EvalReport {
  const cases = names.map((n, i) => sample(n, passed[i] ?? true));
  return { ...summarize(cases, 'A', 'main@1'), caseFingerprint: 'C' };
}

/** 带采样刻度的用例：`passed` 是**次数**，`passed` 布尔由过半决定（与报告同源） */
function sampled(name: string, passed: number, samples: number): CaseResult {
  return { ...sample(name, passed * 2 >= samples), samples, passedSamples: passed };
}

function reportOf(cases: readonly CaseResult[]): EvalReport {
  return { ...summarize(cases, 'A', 'main@1'), caseFingerprint: 'C' };
}

describe('gate × 历史抖动', () => {
  it('不带历史 ⇒ 行为与以前逐字相同（默认路径不许被这个特性改变）', () => {
    const g = gate(report([true, true]), report([false, true]));
    assert.equal(g.code, 'case_regression');
    assert.equal(g.ok, false);
    assert.equal(g.reason, '1 条原本通过的用例变失败：a');
  });

  it('变失败的全是抖动用例 ⇒ 不否决，但给独立结论', () => {
    const g = gate(report([true, true]), report([false, true]), { flaky: new Set(['a']) });
    assert.equal(g.ok, true, '一条天生不稳的用例挂了，不能据此判退步');
    assert.equal(g.code, 'case_regression_flaky', '单独一个 code：下一步该做的是让它稳定');
    assert.deepEqual(g.regressedCases, ['a'], '事实仍然保留 —— 结论不同不等于事实没了');
    assert.match(g.reason, /历史上都不稳定/);
  });

  it('只要混着一条稳的用例变失败 ⇒ 照旧否决', () => {
    const g = gate(report([true, true]), report([false, false]), { flaky: new Set(['a']) });
    assert.equal(g.ok, false);
    assert.equal(g.code, 'case_regression');
    assert.match(g.reason, /^1 条原本通过的用例变失败：b/);
    // 被排除的那条必须写进理由：读的人要能自己复核「排除得对不对」
    assert.match(g.reason, /另有 1 条历史上不稳定，未计入：a/);
  });

  it('名单里有点别的名字不影响判定（不按名字前缀之类的模糊匹配）', () => {
    const g = gate(report([true, true]), report([false, false]), { flaky: new Set(['c']) });
    assert.equal(g.code, 'case_regression');
  });

  it('空名单 = 没有抖动知识，不是「全部抖动」', () => {
    const g = gate(report([true, true]), report([false, true]), { flaky: new Set() });
    assert.equal(g.code, 'case_regression');
    assert.equal(g.reason, '1 条原本通过的用例变失败：a');
  });

  it('抖动不影响其余判据：成本涨了照样拒', () => {
    const base = report([true, true]);
    // 逐条翻倍：门的成本判据读的是**用例级**读数，报告级的汇总数不参与比较
    const cases = base.cases.map((c) => ({ ...c, costUsd: (c.costUsd ?? 0) * 2 }));
    const cand = { ...base, ...summarize(cases, 'A', 'main@1'), caseFingerprint: 'C' };
    const g = gate(base, cand, { flaky: new Set(['a', 'b']) });
    assert.equal(g.code, 'cost_regression', '阈值判据与「用例是否可信」是两件事');
  });
});

describe('gate × 抖动豁免的边界：抖过的用例被「打到 0」', () => {
  it('3/3 → 0/3 不豁免：一次都没过不是抖动，是行为被改掉了', () => {
    // 第三个陌生工程（rsi-ledger）压出来的真实现场：提案把两条守卫用例从 3/3 打到
    // 0/3 与 1/3，门以「历史上不稳定」放行并采纳 —— 账本于是记下一条有害改动
    const base = reportOf([sampled('a', 3, 3), sampled('b', 3, 3)]);
    const cand = reportOf([sampled('a', 0, 3), sampled('b', 3, 3)]);
    const g = gate(base, cand, { flaky: new Set(['a']) });
    assert.equal(g.ok, false);
    assert.equal(g.code, 'case_regression');
    assert.match(g.reason, /一次都没通过/, '要说明豁免为什么没生效，否则读的人以为规则没实现');
  });

  it('3/3 → 1/3 仍按下滑算，但豁免照旧（部分通过 = 还是抖）', () => {
    const base = reportOf([sampled('a', 3, 3), sampled('b', 3, 3)]);
    const cand = reportOf([sampled('a', 1, 3), sampled('b', 3, 3)]);
    const g = gate(base, cand, { flaky: new Set(['a']) });
    assert.equal(g.ok, true);
    assert.equal(g.code, 'case_regression_flaky');
  });

  it('采样只有 1 次时「0/1」不能当塌陷证据 —— 样本不足，照旧豁免', () => {
    // 一次失败就是 0/1，这里没有任何「比历史更糟」的信息
    const base = reportOf([sampled('a', 1, 1), sampled('b', 3, 3)]);
    const cand = reportOf([sampled('a', 0, 1), sampled('b', 3, 3)]);
    const g = gate(base, cand, { flaky: new Set(['a']) });
    assert.equal(g.code, 'case_regression_flaky');
  });

  it('不在抖动名单里的用例打到 0/3 ⇒ 照旧否决，且不会多说一句「豁免没生效」', () => {
    const base = reportOf([sampled('a', 3, 3), sampled('b', 3, 3)]);
    const cand = reportOf([sampled('a', 0, 3), sampled('b', 3, 3)]);
    const g = gate(base, cand, { flaky: new Set() });
    assert.equal(g.code, 'case_regression');
    assert.equal(g.reason, '1 条原本通过的用例变失败：a');
  });
});
