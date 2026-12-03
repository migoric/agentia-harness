import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gate } from '../../src/evals/gate/gate.ts';
import { summarize } from '../../src/evals/report/report.ts';
import type { CaseResult, EvalReport } from '../../src/evals/types.ts';
import type { Proposal, VerifyOutcome } from '../../src/rsi/types.ts';
import { whyNotWorthAccepting } from '../../src/rsi/verify/verify.ts';

function result(name: string, passed: number, samples: number): CaseResult {
  return {
    name,
    task: '做点事',
    passed: passed * 2 >= samples,
    failures: passed === samples ? [] : ['正文缺少 "要点"'],
    tokens: 100,
    costUsd: 0.01,
    iterations: 1,
    durationMs: 50,
    stopReason: 'end_turn',
    excerpt: 'x',
    traceId: 'tr',
    skills: [],
    subagents: [],
    samples,
    passedSamples: passed,
  };
}

function report(cases: readonly CaseResult[]): EvalReport {
  return { ...summarize(cases, 'A', 'main@1'), caseFingerprint: 'C' };
}

const proposal: Proposal = {
  id: 'p1',
  modeId: 'omission:x',
  kind: 'omission',
  layer: 'L1',
  rationale: '测试构造',
  patch: { target: 'agent:main', before: 'a', after: 'b' },
};

function outcome(label: string, baseline: EvalReport, candidate: EvalReport): VerifyOutcome {
  return {
    proposal: { ...proposal, id: label },
    baseline,
    candidate,
    gate: gate(baseline, candidate),
  };
}

describe('采纳收益：通过率涨了不算数，要有用例真的翻过来', () => {
  /**
   * 真机现场（`examples/rsi-ledger`，2026-12-02）：`--repeat 3` 下 15 个采样里多过一次
   * 就是 +6.7pt，门与采纳判据都当成「修好了」，连续采纳两条 —— 事后 `case draft` 的
   * 红绿双跑把它们揭穿：修复后绿跑 0/6，原断言照样挂。
   */
  const base = report([result('a', 3, 3), result('b', 2, 3)]);
  const cand = report([result('a', 3, 3), result('b', 3, 3)]);

  it('没有任何用例由挂变过 ⇒ 拒绝，并说清涨幅撑不起结论、需要多少条用例', () => {
    const o = outcome('p1', base, cand);
    assert.ok(o.gate.passRateDelta > 0, '这个构造本身要满足「通过率确实涨了」');
    assert.deepEqual(o.gate.fixedCases, [], 'b 是 2/3 → 3/3，没有翻转');
    const why = whyNotWorthAccepting(o) ?? '';
    assert.match(why, /没有任何用例由挂变过/);
    // 下一步必须是「加用例」，不是「加采样」：N 与 R 对标准误的贡献相同，只有 N 扩覆盖
    assert.match(why, /约需 \d+ 条用例/);
    assert.match(why, /可检出下限是 \d+\.\dpt/);
    assert.doesNotMatch(why, /加大 --repeat/);
  });

  it('0/3 → 2/3 不算「修好」：过半只是采样过半，不是行为变了', () => {
    // 与 `collapsed`（候选里 0/N）互为镜像：那边把「一次都没过」当行为改变，
    // 这边就不能把「过半」当修好。真实 p=0.5 时观测到 ≥2/3 的概率正好是 50%
    const base = report([result('a', 3, 3), result('b', 0, 3)]);
    const cand = report([result('a', 3, 3), result('b', 2, 3)]);
    const o = outcome('p2b', base, cand);
    assert.deepEqual(o.gate.fixedCases, [], 'b 只过了 2/3，不是全过');
    assert.match(whyNotWorthAccepting(o) ?? '', /撑不起结论/);
  });

  it('有用例由挂变过 ⇒ 采纳（那是真信号，不用看显著性）', () => {
    const fixedBase = report([result('a', 3, 3), result('b', 0, 3)]);
    const fixedCand = report([result('a', 3, 3), result('b', 3, 3)]);
    const o = outcome('p2', fixedBase, fixedCand);
    assert.deepEqual(o.gate.fixedCases, ['b']);
    assert.equal(whyNotWorthAccepting(o), undefined);
  });
});
