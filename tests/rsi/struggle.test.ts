import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { GateResult } from '../../src/evals/gate/gate.ts';
import { describeStruggle, struggleKinds, struggleScore } from '../../src/evals/run/struggle.ts';
import type { CaseResult, EvalReport } from '../../src/evals/types.ts';
import { attribute, collectFailures } from '../../src/rsi/detect/attribute.ts';
import type { FailureMode, VerifyOutcome } from '../../src/rsi/types.ts';
import { struggleImproved } from '../../src/rsi/verify/struggle.ts';

/**
 * 挣扎信号 —— 「断言过了但过程费劲」的归因链。
 *
 * 被守住的几件事：
 * - 采集：断言过了但挣扎分 > 0 的用例也要进失败样本（否则这类浪费永远进不了 RSI 视野）；
 * - 分类：纯挣扎样本判成 `struggle`；同一条用例既有真失败又有挣扎时真失败优先；
 * - 采纳判据：每条用例不变差 + 总分严格下降（不接受「A 省了、B 更费劲」的净额交易）；
 * - 没读数 = 不知道，不当 0 用。
 */

const S = (over: Partial<CaseResult['struggle']> = {}) => ({
  toolErrors: 0,
  toolRecoveries: 0,
  repeatedInputs: 0,
  rereadsAfterCompaction: 0,
  ...over,
});

function res(name: string, passed: boolean, struggle?: CaseResult['struggle']): CaseResult {
  return {
    name,
    task: name,
    passed,
    failures: passed ? [] : ['正文缺少 "结论"'],
    tokens: 100,
    costUsd: 0.01,
    iterations: 1,
    durationMs: 1,
    stopReason: 'end_turn',
    excerpt: '',
    skills: [],
    subagents: [],
    ...(struggle === undefined ? {} : { struggle }),
  };
}

function report(cases: readonly CaseResult[]): EvalReport {
  return {
    total: cases.length,
    passed: cases.filter((c) => c.passed).length,
    passRate: cases.filter((c) => c.passed).length / Math.max(1, cases.length),
    tokens: 100 * cases.length,
    costUsd: 0.01 * cases.length,
    costKnown: true,
    cases,
    assetFingerprint: 'fp',
    agent: 'main@1',
    skillHits: [],
  };
}

function mode(cases: readonly string[]): FailureMode {
  return {
    id: 'struggle:x',
    kind: 'struggle',
    signature: '过程挣扎：连错后恢复',
    count: cases.length,
    cases,
    samples: [],
    targets: [],
  };
}

const GATE_OK: GateResult = {
  ok: true,
  code: 'pass',
  reason: '无变化',
  regressedCases: [],
  fixedCases: [],
  passRateDelta: 0,
  tokenDelta: 0,
  costDelta: undefined,
  costBasis: 'tokens',
  sameAssets: false,
  sameCaseSet: true,
  onlyInBaseline: [],
  onlyInCandidate: [],
  sameModel: true,
  sameAgent: true,
};

function outcome(before: readonly CaseResult[], after: readonly CaseResult[]): VerifyOutcome {
  return {
    proposal: {
      id: 'p-1',
      modeId: 'struggle:x',
      kind: 'struggle',
      rationale: 'r',
      layer: 'L1',
      patch: { target: 'skill:s', before: 'b', after: 'b2' },
    },
    baseline: report(before),
    candidate: report(after),
    gate: GATE_OK,
  };
}

describe('evals/struggle：计分与描述', () => {
  it('分数是四个计数之和；没读数 = undefined（不是 0）', () => {
    assert.equal(struggleScore(undefined), undefined);
    assert.equal(struggleScore(S()), 0);
    assert.equal(struggleScore(S({ toolRecoveries: 2, repeatedInputs: 1 })), 3);
  });

  it('描述列出正的信号；全 0 说「无」', () => {
    assert.equal(describeStruggle(S()), '无');
    assert.equal(
      describeStruggle(S({ toolRecoveries: 2, toolErrors: 1 })),
      '同一工具连错后恢复 2 次、工具失败 1 次',
    );
  });

  it('签名按信号种类聚（不带计数 —— 同类坏法要落到同一个桶）', () => {
    assert.equal(struggleKinds(S({ repeatedInputs: 3 })), '过程挣扎：重复调用');
    assert.equal(
      struggleKinds(S({ toolRecoveries: 1, rereadsAfterCompaction: 2 })),
      '过程挣扎：连错后恢复、压缩后重读',
    );
  });
});

describe('采集与归因：过了但费劲的用例也是样本', () => {
  it('断言通过 + 挣扎分 > 0 ⇒ 进失败样本，failures 是机械描述', () => {
    const samples = collectFailures(report([res('a', true, S({ repeatedInputs: 2 }))]));
    assert.equal(samples.length, 1);
    assert.match(samples[0]?.failures[0] ?? '', /^过程挣扎：重复调用 2 次$/);
    assert.deepEqual(samples[0]?.struggle, S({ repeatedInputs: 2 }));
  });

  it('纯挣扎 ⇒ kind=struggle；断言全过且全 0 ⇒ 不进样本', () => {
    const m = attribute(collectFailures(report([res('a', true, S({ toolErrors: 1 }))])));
    assert.equal(m[0]?.kind, 'struggle');
    assert.match(m[0]?.signature ?? '', /^过程挣扎：工具失败/);
    assert.equal(collectFailures(report([res('b', true, S())])).length, 0);
  });

  it('同一条用例既有真失败又有挣扎：真失败优先（修好结果比省 token 紧要）', () => {
    const samples = collectFailures(report([res('a', false, S({ repeatedInputs: 1 }))]));
    const m = attribute(samples);
    assert.equal(m[0]?.kind, 'wrong_answer', '断言失败不该被挣扎读数改写');
  });
});

describe('struggleImproved：每条不变差 + 总分严格下降', () => {
  it('总分严格下降 ⇒ true', () => {
    const o = outcome(
      [res('a', true, S({ repeatedInputs: 3 }))],
      [res('a', true, S({ repeatedInputs: 1 }))],
    );
    assert.equal(struggleImproved(o, mode(['a'])), true);
  });

  it('总分不变 ⇒ false（没有变化不是收益）', () => {
    const o = outcome(
      [res('a', true, S({ repeatedInputs: 2 }))],
      [res('a', true, S({ repeatedInputs: 2 }))],
    );
    assert.equal(struggleImproved(o, mode(['a'])), false);
  });

  it('不接受净额交易：一条变好、另一条更费劲 ⇒ false', () => {
    const o = outcome(
      [res('a', true, S({ repeatedInputs: 3 })), res('b', true, S({ repeatedInputs: 1 }))],
      [res('a', true, S({ repeatedInputs: 1 })), res('b', true, S({ repeatedInputs: 2 }))],
    );
    assert.equal(struggleImproved(o, mode(['a', 'b'])), false);
  });

  it('两边都没读数（无 trace / 老报告）⇒ false：不知道就不能说变好了', () => {
    const o = outcome([res('a', true)], [res('a', true)]);
    assert.equal(struggleImproved(o, mode(['a'])), false);
  });
});
