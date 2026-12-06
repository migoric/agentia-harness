import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CaseResult, StopReason } from '../../src/evals/types.ts';
import { noReadingsOf, verdictsOf } from '../../src/rsi/verify/regress.ts';

/**
 * 回归监测的口径 —— 与回归门共用 `evals/run/broken.ts` 那把尺子。
 *
 * 这两个判据此前各写了一遍：`stopReason` 三个字面量在内联比较里抄了一份，
 * 「过了没有」直接读 `c.passed`。两者只在 `--repeat > 1` 时分叉，而分叉的代价是
 * `--revert` 回滚一条真修好了东西的采纳 —— 所以这里把形状钉住，不再靠默认单采样
 * 恰好等价来兜。
 *
 * 走纯函数而不是完整链路：造一次多采样跑分要起模型，而这里要验的只是「怎么读
 * 一份报告」。
 */
function caseOf(
  name: string,
  opts: {
    readonly passed: boolean;
    readonly samples?: number;
    readonly passedSamples?: number;
    readonly brokenSamples?: number;
    readonly stopReason?: StopReason;
  },
): CaseResult {
  return {
    name,
    task: `任务 ${name}`,
    passed: opts.passed,
    failures: opts.passed ? [] : ['正文缺少 "结论"'],
    ...(opts.samples !== undefined ? { samples: opts.samples } : {}),
    ...(opts.passedSamples !== undefined ? { passedSamples: opts.passedSamples } : {}),
    ...(opts.brokenSamples !== undefined ? { brokenSamples: opts.brokenSamples } : {}),
    tokens: 10,
    costUsd: 0,
    iterations: 1,
    durationMs: 1,
    stopReason: opts.stopReason ?? 'end_turn',
    excerpt: '',
    skills: [],
    subagents: [],
  };
}

describe('回归监测：按跑成的采样判退步（与门同一把尺子）', () => {
  it('1 过 2 崩不算退步 —— 门说这条过了，监测也得这么说', () => {
    // 报告里的 `passed` 是 false（按发起过的 3 次算），但 2 次端点超时没有交出
    // 任何结果。按它判退步，`--revert` 会回滚一条其实没被改坏的采纳。
    const v = verdictsOf(
      ['a'],
      [
        caseOf('a', {
          passed: false,
          samples: 3,
          passedSamples: 1,
          brokenSamples: 2,
          stopReason: 'timeout',
        }),
      ],
    );
    assert.deepEqual(v.regressed, []);
    assert.deepEqual(v.actual, ['a']);
  });

  it('0/3 且三次都跑成了 ⇒ 仍然是退步（不能借「也许崩过」放过真回归）', () => {
    const v = verdictsOf(
      ['a'],
      [caseOf('a', { passed: false, samples: 3, passedSamples: 0, brokenSamples: 0 })],
    );
    assert.deepEqual(
      v.regressed.map((r) => r.case),
      ['a'],
    );
    assert.deepEqual(v.actual, []);
  });

  it('全部采样都崩掉 ⇒ 不算退步：那是没有读数，不是资产变差', () => {
    const v = verdictsOf(
      ['a'],
      [
        caseOf('a', {
          passed: false,
          samples: 3,
          passedSamples: 0,
          brokenSamples: 3,
          stopReason: 'error',
        }),
      ],
    );
    assert.deepEqual(v.regressed, []);
  });

  it('老的多采样报告（没有 brokenSamples）行为不变：按报告里的布尔判', () => {
    // 缺席 = 不知道崩了几次（见 `brokenSamplesOf` 的三态），按 0 读。
    // 1 过 2 挂 的旧报告因此仍算退步 —— 这是刻意保留的口径，不是回归。
    const legacy = verdictsOf(
      ['a'],
      [caseOf('a', { passed: false, samples: 3, passedSamples: 1 })],
    );
    assert.deepEqual(
      legacy.regressed.map((r) => r.case),
      ['a'],
    );
    const single = verdictsOf(['a'], [caseOf('a', { passed: false, stopReason: 'end_turn' })]);
    assert.deepEqual(
      single.regressed.map((r) => r.case),
      ['a'],
    );
  });

  it('采纳时就不成立的用例不进 expected，现在挂了也不算退步', () => {
    const v = verdictsOf(
      [],
      [caseOf('a', { passed: false, samples: 3, passedSamples: 0, brokenSamples: 0 })],
    );
    assert.deepEqual(v.regressed, []);
  });
});

describe('「全都没跑起来」的守卫：不能把端点抖动读成基础设施全挂', () => {
  it('每条都 2 过 1 崩 ⇒ 不是「全都没跑起来」', () => {
    // 用例级 `stopReason` 记的是代表样本（失败优先）的收尾原因，所以这五条都带着
    // `timeout`。旧判据按它数，会得出「所有用例都没跑起来」并拒绝监测 ——
    // 而这批跑分实际交出了 2/3 的读数。
    const cases = ['a', 'b', 'c', 'd', 'e'].map((n) =>
      caseOf(n, {
        passed: true,
        samples: 3,
        passedSamples: 2,
        brokenSamples: 1,
        stopReason: 'timeout',
      }),
    );
    assert.equal(noReadingsOf(cases), false);
  });

  it('每条的全部采样都崩 ⇒ 确实全都没跑起来', () => {
    const cases = ['a', 'b'].map((n) =>
      caseOf(n, {
        passed: false,
        samples: 3,
        passedSamples: 0,
        brokenSamples: 3,
        stopReason: 'error',
      }),
    );
    assert.equal(noReadingsOf(cases), true);
  });

  it('单次采样的 error（没有 samples）仍然算没跑起来 —— 默认口径不变', () => {
    assert.equal(noReadingsOf([caseOf('a', { passed: false, stopReason: 'error' })]), true);
    assert.equal(
      noReadingsOf([
        caseOf('a', { passed: false, stopReason: 'error' }),
        caseOf('b', { passed: false, stopReason: 'threw' }),
      ]),
      true,
    );
  });

  it('单次采样但正常收尾（只是没做对）⇒ 有读数，不是「没跑起来」', () => {
    assert.equal(noReadingsOf([caseOf('a', { passed: false, stopReason: 'end_turn' })]), false);
  });

  it('空集合不算「全都没跑起来」（没有任何用例时该由调用方另说）', () => {
    assert.equal(noReadingsOf([]), false);
  });
});
