import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gate } from '../../src/evals/gate/gate.ts';
import { significance, significanceLabel } from '../../src/evals/gate/significance.ts';
import { sliceGateOf } from '../../src/evals/gate/slices.ts';
import { summarize } from '../../src/evals/report/report.ts';
import type { CaseResult, EvalReport } from '../../src/evals/types.ts';

/**
 * 统计可信度升级（2026-12-16）的口径测试：
 * 1. 配对符号翻转检验（以用例为配对单元）取代边际检验作判定依据；
 * 2. 业务域切片退步判据（最小片大小 + 配对检验 + Bonferroni 校正）；
 * 3. 两条都保持「单条用例退回边际检验」「可以不启用切片判据」的退路。
 */

function sampled(
  rows: readonly {
    readonly name: string;
    readonly samples: number;
    readonly passed: number;
    readonly tags?: readonly string[];
  }[],
  fp = 'A',
): EvalReport {
  const cases: CaseResult[] = rows.map((r) => ({
    name: r.name,
    task: '做点事',
    passed: r.passed * 2 >= r.samples,
    failures: [],
    tokens: 100,
    costUsd: 0.01,
    iterations: 1,
    durationMs: 50,
    stopReason: 'end_turn',
    excerpt: '',
    traceId: 'tr',
    skills: [],
    subagents: [],
    samples: r.samples,
    passedSamples: r.passed,
    ...(r.tags !== undefined ? { tags: r.tags } : {}),
  }));
  return summarize(cases, fp, 'main@1');
}

function uniform(n: number, passed: number, per = 3, tags?: readonly string[]): EvalReport {
  return sampled(
    Array.from({ length: n }, (_, i) => ({
      name: `c${i}`,
      samples: per,
      passed,
      ...(tags !== undefined ? { tags } : {}),
    })),
  );
}

/** 同上但候选侧每条掉到 `to` 次通过 */
function drop(n: number, to: number, per = 3, tags?: readonly string[]): EvalReport {
  return sampled(
    Array.from({ length: n }, (_, i) => ({
      name: `c${i}`,
      samples: per,
      passed: to,
      ...(tags !== undefined ? { tags } : {}),
    })),
  );
}

describe('配对检验（符号翻转置换）', () => {
  it('每条用例一致地掉一点（20 条 3/3 → 2/3）：走 Monte Carlo 并判显著', () => {
    const base = uniform(20, 3, 3);
    const cand = drop(20, 2);
    const sig = significance(base, cand);
    assert.ok(sig !== undefined);
    assert.equal(sig.basis, 'paired');
    assert.equal(sig.paired?.cases, 20);
    assert.equal(sig.paired?.down, 20);
    assert.equal(sig.paired?.up, 0);
    assert.equal(sig.paired?.method, 'monte-carlo');
    // 20 条全部同向：4000 次重抽里没有一次同向极端，Monte Carlo `(0+1)/(4000+1)`
    assert.ok(Math.abs((sig.paired?.p ?? 1) - 1 / 4001) < 1e-12);
    assert.equal(sig.decisionP, sig.paired?.p);
    assert.equal(sig.significant, true);
  });

  it('正相关配对（8 条用例一致从 2/3 掉到 1/3）：配对 p 明显小于边际 Fisher p', () => {
    // 边际检验把 24 个采样当独立观测；同一用例的采样共享难度，独立性不成立，
    // 于是它高估地算了方差。配对检验改成看每条用例自己的变化：8/8 同向，
    // 精确 p = 1/2^8 = 0.0039，而 Fisher 只给 0.0211。
    const base = uniform(8, 2, 3);
    const cand = drop(8, 1, 3);
    const sig = significance(base, cand);
    assert.ok(sig !== undefined);
    assert.equal(sig.paired?.method, 'exact');
    assert.ok(Math.abs((sig.paired?.p ?? 0) - 1 / 256) < 1e-12);
    assert.ok(sig.p > 0.02 && sig.p < 0.022, `Fisher p 应约 0.0211，实际 ${sig.p}`);
    assert.equal(sig.significant, true);
  });

  it('精确枚举：3 条用例全翻面，单侧 p = 1/8（不会把 3 对的一致翻转吹成显著）', () => {
    const base = uniform(3, 3, 3);
    const cand = drop(3, 0);
    const sig = significance(base, cand);
    assert.ok(sig !== undefined);
    assert.equal(sig.paired?.method, 'exact');
    assert.equal(sig.paired?.p, 1 / 8);
    assert.equal(sig.significant, false, '3 对翻转的配对精确检验 p=0.125');
    // 边际 Fisher 却给了显著（0/9 vs 9/9）—— 这正是旧口径高估的方向
    assert.ok(sig.p <= 0.05);
    assert.equal(significanceLabel(sig), '配对精确检验');
    assert.equal(sig.improved, false);
  });

  it('只有一条用例时退回边际精确检验（配对没有可交换的对照）', () => {
    const base = sampled([{ name: 'a', samples: 3, passed: 3 }]);
    const cand = sampled([{ name: 'a', samples: 3, passed: 0 }]);
    const sig = significance(base, cand);
    assert.ok(sig !== undefined);
    assert.equal(sig.basis, 'marginal');
    assert.equal(sig.paired, undefined);
    assert.equal(sig.decisionP, sig.p);
    assert.equal(sig.significant, true, '单条用例仍是原来的边际精确检验');
    assert.equal(significanceLabel(sig), '单侧精确检验');
  });

  it('Monte Carlo 结果确定可复现，且换方向对称', () => {
    const base = uniform(20, 3, 3);
    const cand = drop(20, 2);
    const a = significance(base, cand);
    const b = significance(base, cand);
    assert.equal(a?.paired?.p, b?.paired?.p);
    const flipped = significance(cand, base);
    assert.equal(flipped?.paired?.p, a?.paired?.p, '符号翻转零分布对称，换方向 p 不变');
    assert.equal(flipped?.improved, true);
    assert.equal(flipped?.significant, false);
  });
});

describe('业务域切片退步判据', () => {
  it('全局通过率不变，但一个域 6 条用例一致下滑 ⇒ slice_regression 否决', () => {
    // 退款域 6 条：3/3 → 2/3（每条掉 1/3，配对精确 p = 1/64 ≈ 0.0156）
    // 咨询域 2 条：0/3 → 3/3（抵消全局，且全局样本级差为 0）
    const base = sampled([
      ...Array.from({ length: 6 }, (_, i) => ({
        name: `r${i}`,
        samples: 3,
        passed: 3,
        tags: ['退款'],
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        name: `q${i}`,
        samples: 3,
        passed: 0,
        tags: ['咨询'],
      })),
    ]);
    const cand = sampled([
      ...Array.from({ length: 6 }, (_, i) => ({
        name: `r${i}`,
        samples: 3,
        passed: 2,
        tags: ['退款'],
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        name: `q${i}`,
        samples: 3,
        passed: 3,
        tags: ['咨询'],
      })),
    ]);
    const g = gate(base, cand);
    assert.equal(g.ok, false);
    assert.equal(g.code, 'slice_regression');
    assert.deepEqual(g.sliceRegressions, ['退款']);
    assert.match(g.reason, /退款 100% → 67%/);
    assert.match(g.reason, /Bonferroni/);
    // 关掉切片判据就回到「全局没变差」的旧结论
    const off = gate(base, cand, { sliceGate: false });
    assert.equal(off.code, 'pass');
    assert.equal(off.ok, true);
  });

  it('切片不足 5 条不判（4 条掉 1/3 只做可见性，不否决）', () => {
    const base = sampled([
      ...Array.from({ length: 4 }, (_, i) => ({
        name: `r${i}`,
        samples: 3,
        passed: 3,
        tags: ['退款'],
      })),
      { name: 'x', samples: 3, passed: 0 },
    ]);
    const cand = sampled([
      ...Array.from({ length: 4 }, (_, i) => ({
        name: `r${i}`,
        samples: 3,
        passed: 2,
        tags: ['退款'],
      })),
      { name: 'x', samples: 3, passed: 3 },
    ]);
    const s = sliceGateOf(base, cand, null);
    assert.equal(s, undefined, '退款只有 4 条 < 5，不参与判据');
    const g = gate(base, cand);
    assert.notEqual(g.code, 'slice_regression');
    assert.equal(g.ok, true);
  });

  it('Bonferroni：可测切片越多阈值越严（5 条统一下滑在 1 个切片显著、2 个切片不显著）', () => {
    const make = (extraTag: boolean): { base: EvalReport; cand: EvalReport } => {
      const baseRows: { name: string; samples: number; passed: number; tags: string[] }[] = [
        ...Array.from({ length: 5 }, (_, i) => ({
          name: `r${i}`,
          samples: 3,
          passed: 3,
          tags: ['退款'],
        })),
        { name: 'x', samples: 3, passed: 0, tags: ['其他'] },
      ];
      const candRows = [
        ...Array.from({ length: 5 }, (_, i) => ({
          name: `r${i}`,
          samples: 3,
          passed: 2,
          tags: ['退款'],
        })),
        { name: 'x', samples: 3, passed: 3, tags: ['其他'] },
      ];
      if (extraTag) {
        for (let i = 0; i < 5; i++) {
          baseRows.push({ name: `m${i}`, samples: 3, passed: 3, tags: ['物流'] });
          candRows.push({ name: `m${i}`, samples: 3, passed: 3, tags: ['物流'] });
        }
      }
      return { base: sampled(baseRows), cand: sampled(candRows) };
    };
    // 1 个可测切片：阈值 0.05，5 条统一下滑的配对精确 p = 1/32 ≈ 0.0313 ≤ 0.05
    const single = make(false);
    const s1 = sliceGateOf(single.base, single.cand, null);
    assert.equal(s1?.tested, 1);
    assert.equal(s1?.regressed.length, 1);
    assert.ok(Math.abs((s1?.regressed[0]?.p ?? 0) - 1 / 32) < 1e-12);
    // 2 个可测切片：阈值 0.025，同一个 p 不再显著
    const dual = make(true);
    const s2 = sliceGateOf(dual.base, dual.cand, null);
    assert.equal(s2?.tested, 2);
    assert.equal(s2?.regressed.length, 0, 'Bonferroni 校正后 0.0313 > 0.025，不构成否决');
    assert.equal(s2?.findings[0]?.threshold, 0.025);
    const g2 = gate(dual.base, dual.cand);
    assert.notEqual(g2.code, 'slice_regression');
  });

  it('sliceMinCases 可调，且 alpha 透传到切片阈值', () => {
    const base = drop(4, 3, 3, ['退款']);
    const cand = drop(4, 2, 3, ['退款']);
    const strict = sliceGateOf(base, cand, null, { minCases: 4, alpha: 0.02 });
    assert.equal(strict?.tested, 1);
    // 4 条统一下滑 p = 1/16 = 0.0625，超过更严的 alpha 0.02
    assert.equal(strict?.regressed.length, 0);
    assert.equal(strict?.findings[0]?.threshold, 0.02);
    const loose = sliceGateOf(base, cand, null, { minCases: 4 });
    assert.equal(loose?.regressed.length, 0, '1/16 > 0.05，4 条仍不够显著');
  });
});
