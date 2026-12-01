/**
 * 报告结构版本 + 路由准确率（ADR §7 的判据 10 / 27）。
 *
 * 两条都在防同一类失败：**读数在，含义丢了**。
 *
 * - 判据 10：老报告没有 `schemaVersion`。如果读侧把它当成「坏报告」拒读，历史上
 *   所有基线一次性作废；如果当成「v0 且字段齐全」，下次加字段就会静默读成空值。
 *   正确做法是**按 v1 读、不炸**，遇到比本进程新的版本只出声不拒读。
 * - 判据 27：路由塌缩的典型形状是「通过率不变甚至微涨，但所有请求都派给同一个 agent」。
 *   只看 passRate 的门看不出来，而意图层与成本模型会同时失效。
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { GateResult } from '../../src/evals/gate/gate.ts';
import {
  EVAL_REPORT_SCHEMA_VERSION,
  reportSchemaVersion,
  summarize,
} from '../../src/evals/report/report.ts';
import type { CaseResult, EvalReport } from '../../src/evals/types.ts';
import type { VerifyOutcome } from '../../src/rsi/types.ts';
import { isWorthAccepting, whyNotWorthAccepting } from '../../src/rsi/verify/verify.ts';

function caseResult(over: Partial<CaseResult> & { name: string }): CaseResult {
  return {
    task: 't',
    passed: true,
    failures: [],
    tokens: 10,
    costUsd: 0.01,
    iterations: 1,
    durationMs: 5,
    stopReason: 'end_turn',
    excerpt: '',
    skills: [],
    subagents: [],
    ...over,
  };
}

function report(cases: readonly CaseResult[], over: Partial<EvalReport> = {}): EvalReport {
  return { ...summarize(cases, 'fp', 'main'), ...over };
}

function gateResult(over: Partial<GateResult> = {}): GateResult {
  return {
    ok: true,
    code: 'pass',
    reason: '无变化',
    regressedCases: [],
    fixedCases: [],
    passRateDelta: 0,
    tokenDelta: 0,
    costDelta: 0,
    costBasis: 'cost',
    sameAssets: false,
    sameCaseSet: true,
    onlyInBaseline: [],
    onlyInCandidate: [],
    sameModel: true,
    sameAgent: true,
    ...over,
  };
}

function outcome(baseline: EvalReport, candidate: EvalReport, gate: Partial<GateResult> = {}) {
  return {
    proposal: { id: 'p', target: 'skill:a', patch: { target: 'skill:a', before: 'x', after: 'y' } },
    baseline,
    candidate,
    gate: gateResult(gate),
  } as unknown as VerifyOutcome;
}

describe('报告结构版本', () => {
  it('新写的报告带当前版本号', () => {
    const r = report([caseResult({ name: 'a' })]);
    assert.equal(r.schemaVersion, EVAL_REPORT_SCHEMA_VERSION);
  });

  it('老报告（无该字段）按 v1 读，不炸', () => {
    const oldReport: { total: number; cases: never[]; schemaVersion?: unknown } = {
      total: 1,
      cases: [],
    };
    assert.equal(reportSchemaVersion(oldReport), 1);
  });

  it('坏值（0 / 负数 / 字符串 / 非整数）一律按 v1 —— 不把「坏报告」伪装成新版本', () => {
    for (const bad of [0, -1, '2', 1.5, null, undefined]) {
      assert.equal(reportSchemaVersion({ schemaVersion: bad }), 1, `对 ${String(bad)}`);
    }
    assert.equal(reportSchemaVersion({ schemaVersion: 3 }), 3);
  });
});

describe('路由准确率', () => {
  it('只在「期望与实际都有值」的用例上计分', () => {
    const r = report([
      caseResult({ name: 'a', expectRoute: 'billing', routedTo: 'billing' }),
      caseResult({ name: 'b', expectRoute: 'billing', routedTo: 'report' }),
      // 没声明期望：不进分母（否则「没测」会被算成「测错」）
      caseResult({ name: 'c', routedTo: 'report' }),
      // 声明了但执行器没采到实际值：同样不进分母
      caseResult({ name: 'd', expectRoute: 'report' }),
    ]);
    assert.equal(r.routeCases, 2);
    assert.equal(r.routeAccuracy, 0.5);
  });

  it('一条都没声明 route 时，读数缺席而不是 0', () => {
    const r = report([caseResult({ name: 'a' })]);
    assert.equal(r.routeAccuracy, undefined);
    assert.equal(r.routeCases, undefined);
  });
});

describe('采纳判据：路由不塌缩', () => {
  it('通过率涨了、但路由准确率掉了 ⇒ 不采纳', () => {
    const baseline = report([], { routeAccuracy: 0.9, routeCases: 10 });
    const candidate = report([], { routeAccuracy: 0.5, routeCases: 10 });
    assert.equal(
      isWorthAccepting(outcome(baseline, candidate, { passRateDelta: 0.1, fixedCases: ['x'] })),
      false,
    );
  });

  it('路由持平或更好时，原判据照常生效', () => {
    const baseline = report([], { routeAccuracy: 0.9, routeCases: 10 });
    const same = report([], { routeAccuracy: 0.9, routeCases: 10 });
    assert.equal(
      isWorthAccepting(outcome(baseline, same, { passRateDelta: 0.1, fixedCases: ['x'] })),
      true,
    );
    const better = report([], { routeAccuracy: 1, routeCases: 10 });
    assert.equal(
      isWorthAccepting(outcome(baseline, better, { passRateDelta: 0.1, fixedCases: ['x'] })),
      true,
    );
  });

  it('读数缺席时不做判断（不知道 ≠ 没退化）', () => {
    const baseline = report([]);
    const candidate = report([], { routeAccuracy: 0.1, routeCases: 10 });
    assert.equal(
      isWorthAccepting(outcome(baseline, candidate, { passRateDelta: 0.1, fixedCases: ['x'] })),
      true,
    );
  });
});

/**
 * 路由**分片** —— 全局准确率看不见「谁被抢了」。
 *
 * 描述改动（`--knobs l1`）的典型坏形状是流量转移：A 的请求全被派给 B，总体命中
 * 数甚至可能不变（B 答得也没错），而 A 从此不再被选中。全局比值会把这个事故读成
 * 「无变化」，分片必须把它指出来 —— 而且要点名到 route。
 */
describe('路由分片：谁被抢了', () => {
  it('逐路由聚合命中率，总分与分片同源', () => {
    const r = report([
      caseResult({ name: 'a1', expectRoute: 'billing', routedTo: 'billing' }),
      caseResult({ name: 'a2', expectRoute: 'billing', routedTo: 'support' }),
      caseResult({ name: 'b1', expectRoute: 'support', routedTo: 'support' }),
    ]);
    assert.equal(r.routeCases, 3);
    assert.equal(r.routeAccuracy, 2 / 3);
    assert.deepEqual(r.routeSlices, [
      { route: 'billing', cases: 2, hit: 1, accuracy: 0.5 },
      { route: 'support', cases: 1, hit: 1, accuracy: 1 },
    ]);
  });

  it('没有任何路由用例时缺席（不是空数组 —— 「没测」不等于「全对」）', () => {
    assert.equal(report([caseResult({ name: 'a' })]).routeSlices, undefined);
  });

  it('全局持平、但一条路由掉了 ⇒ 拒绝，且理由点名到 route', () => {
    // 基线：billing 2/2、support 0/2 ⇒ 总 2/4
    // 候选：billing 0/2、support 2/2 ⇒ 总 2/4（一模一样）
    const baseline = report([
      caseResult({ name: 'a1', expectRoute: 'billing', routedTo: 'billing' }),
      caseResult({ name: 'a2', expectRoute: 'billing', routedTo: 'billing' }),
      caseResult({ name: 'b1', expectRoute: 'support', routedTo: 'billing' }),
      caseResult({ name: 'b2', expectRoute: 'support', routedTo: 'billing' }),
    ]);
    const candidate = report([
      caseResult({ name: 'a1', expectRoute: 'billing', routedTo: 'support' }),
      caseResult({ name: 'a2', expectRoute: 'billing', routedTo: 'support' }),
      caseResult({ name: 'b1', expectRoute: 'support', routedTo: 'support' }),
      caseResult({ name: 'b2', expectRoute: 'support', routedTo: 'support' }),
    ]);
    assert.equal(baseline.routeAccuracy, candidate.routeAccuracy, '总分确实持平');
    const why = whyNotWorthAccepting(
      outcome(baseline, candidate, { passRateDelta: 0.1, fixedCases: ['x'] }),
    );
    assert.match(why ?? '', /billing/);
    assert.match(why ?? '', /100% → 0%/);
  });

  it('分片读数缺席时不做判断（老报告没有它）', () => {
    const baseline = report([], { routeAccuracy: 0.9, routeCases: 10 });
    const candidate = report([], { routeAccuracy: 0.9, routeCases: 10 });
    assert.equal(
      isWorthAccepting(outcome(baseline, candidate, { passRateDelta: 0.1, fixedCases: ['x'] })),
      true,
    );
  });
});

/**
 * 抖动不当判据（H-1）。
 *
 * 意图层是 LLM 派单，同一份资产两次可能派给不同的人。`--repeat 3` 下一条用例
 * 2/3 派对了，旧实现把「派错那次」写进报告 ⇒ 100% → 0% ⇒ 整条提案被路由否决。
 * 这条路径此前只对通过率做了样本聚合，路由没有。
 */
describe('路由有采样分歧时，下降不作判据', () => {
  it('分歧路线上 100% → 50% ⇒ 不因路由否决，但理由里点明分歧', () => {
    const baseline = report([
      caseResult({ name: 'a1', expectRoute: 'billing', routedTo: 'billing' }),
      caseResult({ name: 'a2', expectRoute: 'billing', routedTo: 'billing' }),
    ]);
    const candidate = report([
      // 3 次采样里 2 次派对 ⇒ 多数派 billing，但带 1 个分歧样本
      caseResult({
        name: 'a1',
        expectRoute: 'billing',
        routedTo: 'billing',
        routeDisagreement: 1,
      }),
      caseResult({ name: 'a2', expectRoute: 'billing', routedTo: 'billing' }),
    ]);
    const why = whyNotWorthAccepting(
      outcome(baseline, candidate, { passRateDelta: 0, fixedCases: [] }),
    );
    assert.doesNotMatch(why ?? '', /路由准确率在这些目标上下降/, '不作否决');
    assert.match(why ?? '', /没有任何用例变好/, '结论仍由「没有收益」给出');
    assert.match(why ?? '', /不一致/, '但要说清这次读数为什么不可判');
  });

  it('没有分歧时，同样的下降照旧否决 —— 别把这条纪律读成「路由不看了」', () => {
    const baseline = report([
      caseResult({ name: 'a1', expectRoute: 'billing', routedTo: 'billing' }),
      caseResult({ name: 'a2', expectRoute: 'billing', routedTo: 'billing' }),
    ]);
    const candidate = report([
      caseResult({ name: 'a1', expectRoute: 'billing', routedTo: 'support' }),
      caseResult({ name: 'a2', expectRoute: 'billing', routedTo: 'support' }),
    ]);
    const why = whyNotWorthAccepting(
      outcome(baseline, candidate, { passRateDelta: 0.2, fixedCases: ['x'] }),
    );
    assert.match(why ?? '', /路由准确率在这些目标上下降/);
  });

  it('有分歧的那条不算命中：3 次里 2 次派对仍计为未命中（宁可错拒）', () => {
    const r = report([
      caseResult({
        name: 'a1',
        expectRoute: 'billing',
        routedTo: 'billing',
        routeDisagreement: 1,
      }),
      caseResult({ name: 'a2', expectRoute: 'billing', routedTo: 'billing' }),
    ]);
    assert.equal(r.routeAccuracy, 0.5);
    assert.deepEqual(r.routeSlices, [
      { route: 'billing', cases: 2, hit: 1, accuracy: 0.5, disagreement: 1 },
    ]);
  });
});

/**
 * B-1：全局路由判据此前只挡候选侧噪声。
 *
 * 分片判据（`routeDrops` / `noisyRouteDrops`）两侧都看，但 `routeAccuracy` 那条只看
 * 候选侧 —— 于是「基线抖过一次（保守口径已把那次算成未命中）、候选恰好干净」这种组合，
 * 会把一个**本身不可判**的读数当成确定下降（或确定没下降）。前者的方向是「放过」，
 * 与「宁可错拒」相反。
 */
describe('基线侧的采样分歧同样让读数不可判（B-1）', () => {
  it('基线有分歧 + 候选干净 + 准确率下降 ⇒ 不因路由否决，理由点明不可判', () => {
    const baseline = report([
      caseResult({ name: 'a1', expectRoute: 'billing', routedTo: 'billing' }),
      caseResult({ name: 'a2', expectRoute: 'billing', routedTo: 'billing' }),
      // 3 次采样里派歪过一次：保守口径下不算命中，所以基线那个数**已经被低估**
      caseResult({ name: 'a3', expectRoute: 'billing', routedTo: 'support', routeDisagreement: 1 }),
    ]);
    const candidate = report([
      caseResult({ name: 'a1', expectRoute: 'billing', routedTo: 'billing' }),
      caseResult({ name: 'a2', expectRoute: 'billing', routedTo: 'support' }),
      caseResult({ name: 'a3', expectRoute: 'billing', routedTo: 'support' }),
    ]);
    assert.ok(
      (candidate.routeAccuracy ?? 1) < (baseline.routeAccuracy ?? 0),
      '前提：候选全局准确率确实更低',
    );
    const why = whyNotWorthAccepting(
      outcome(baseline, candidate, { passRateDelta: 0, fixedCases: [] }),
    );
    assert.doesNotMatch(why ?? '', /路由准确率下降/, '基线有分歧 ⇒ 这条读数不作判据');
    assert.match(why ?? '', /不可判/);
    assert.match(why ?? '', /基线有 1 条分歧/);
    assert.match(why ?? '', /候选无分歧/);
  });
});
