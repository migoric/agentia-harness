import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gate } from '../../src/evals/gate/gate.ts';
import { casesFor } from '../../src/evals/gate/power.ts';
import { significance } from '../../src/evals/gate/significance.ts';
import { summarize, wilsonInterval } from '../../src/evals/report/report.ts';
import { aggregateSamples } from '../../src/evals/run/sample.ts';
import type { CaseResult, EvalCase, EvalReport } from '../../src/evals/types.ts';

const CASE: EvalCase = { name: 'a', task: '做点事', expect: {}, path: 'evals/a.md' };

function sample(passed: boolean, extra: Partial<CaseResult> = {}): CaseResult {
  return {
    name: 'a',
    task: '做点事',
    passed,
    failures: passed ? [] : ['正文缺少 "要点"'],
    tokens: 100,
    costUsd: 0.01,
    iterations: 1,
    durationMs: 50,
    stopReason: 'end_turn',
    excerpt: passed ? '好的' : '不行',
    traceId: passed ? 'tr-ok' : 'tr-bad',
    skills: [],
    subagents: [],
    ...extra,
  };
}

/** 造一份报告：每条用例给定「采了几次 / 过了几次」，与真实路径同一套汇总 */
function sampled(
  rows: readonly { readonly name: string; readonly samples: number; readonly passed: number }[],
  fp = 'A',
): EvalReport {
  const cases: CaseResult[] = rows.map((r) => ({
    ...sample(r.passed * 2 >= r.samples, { failures: [] }),
    name: r.name,
    passed: r.passed * 2 >= r.samples,
    samples: r.samples,
    passedSamples: r.passed,
  }));
  return summarize(cases, fp, 'main@1');
}

/**
 * 造一份「同一通过率、但样本量大」的报告：把 `totalPassed` 摊到 `cases` 条用例上。
 *
 * 与 `sampled` 分开只因为笔数：几百条用例逐个写明没人看得下去，而这里要考的是
 * **样本量本身**（权重跨度），不是某条用例的判定。
 */
function wide(totalPassed: number, fp: string, cases = 100, per = 3): EvalReport {
  const full = Math.floor(totalPassed / per);
  const rem = totalPassed % per;
  const rows = Array.from({ length: cases }, (_, i) => {
    const passedSamples = i < full ? per : i === full ? rem : 0;
    return { name: `c${i}`, samples: per, passed: passedSamples };
  });
  return sampled(rows, fp);
}

/**
 * 精确单侧尾概率（BigInt 有理数，最后一步才落成 double）。
 *
 * 存在的理由：`fisherTail` 是**递推 + 等比缩放**的近似实现，它的正确性只能拿
 * 定义式对拍。定义式在这里，因为它只在测试里值得存在 —— 生产路径要的是 O(1) 内存。
 */
function exactFisher(
  candTotal: number,
  candPassed: number,
  baseTotal: number,
  basePassed: number,
  dir: 'greater' | 'less',
): number {
  const n = candTotal;
  const N = candTotal + baseTotal;
  const K = candPassed + basePassed;
  const choose = (a: number, b: number): bigint => {
    if (b < 0 || b > a) return 0n;
    let r = 1n;
    for (let i = 1; i <= b; i++) r = (r * BigInt(a - b + i)) / BigInt(i);
    return r;
  };
  let tail = 0n;
  let total = 0n;
  const lo = Math.max(0, n - (N - K));
  const hi = Math.min(K, n);
  for (let k = lo; k <= hi; k++) {
    const w = choose(K, k) * choose(N - K, n - k);
    total += w;
    if (dir === 'greater' ? k >= candPassed : k <= candPassed) tail += w;
  }
  return Number((tail * 10n ** 24n) / total) / 1e24;
}

describe('aggregateSamples', () => {
  it('全过：passed 为真，样本数与通过数如实记下，token 与成本求和', () => {
    const out = aggregateSamples(CASE, [sample(true), sample(true), sample(true)]);
    assert.equal(out.passed, true);
    assert.equal(out.samples, 3);
    assert.equal(out.passedSamples, 3);
    assert.equal(out.tokens, 300, '三次真花掉的 token 必须求和');
    assert.equal(out.costUsd, 0.03, '求和，不是取平均 —— 报告要能对上账');
    assert.equal(out.durationMs, 150);
  });

  it('过半即通过：2/3 过，且不受「全过才算」的苛求', () => {
    const out = aggregateSamples(CASE, [sample(true), sample(true), sample(false)]);
    assert.equal(out.passed, true, '温度不为 0 时要求次次通过，等于把所有正常改动都拒掉');
    assert.equal(out.passedSamples, 2);
    // 证据字段取第一条失败的：诊断要看坏的那次
    assert.equal(out.excerpt, '不行');
    assert.equal(out.traceId, 'tr-bad');
  });

  it('一半一半算通过（边界），一比二算失败', () => {
    assert.equal(aggregateSamples(CASE, [sample(true), sample(false)]).passed, true);
    const out = aggregateSamples(CASE, [sample(true), sample(false), sample(false)]);
    assert.equal(out.passed, false);
    assert.equal(out.passedSamples, 1);
  });

  it('失败原因带计数，且排序固定（报告要能逐字节比对）', () => {
    const a = aggregateSamples(CASE, [
      sample(false, { failures: ['缺 A'] }),
      sample(false, { failures: ['缺 A'] }),
      sample(false, { failures: ['缺 B'] }),
    ]);
    assert.deepEqual(a.failures, ['缺 A（2/3 次）', '缺 B（1/3 次）']);

    // 同样的计数换一个采样顺序，输出必须一致
    const b = aggregateSamples(CASE, [
      sample(false, { failures: ['缺 B'] }),
      sample(false, { failures: ['缺 A'] }),
      sample(false, { failures: ['缺 A'] }),
    ]);
    assert.deepEqual(b.failures, a.failures);
  });

  it('每次都出现的失败不写计数（省掉噪声，理由本身已经完整）', () => {
    const out = aggregateSamples(CASE, [sample(false), sample(false)]);
    assert.deepEqual(out.failures, ['正文缺少 "要点"']);
  });

  it('一边有成本读数一边没有 ⇒ 整条成本未知，不是把它们加起来', () => {
    const out = aggregateSamples(CASE, [sample(true), sample(true, { costUsd: undefined })]);
    assert.equal(out.costUsd, undefined, '把缺席当 0 会让「便宜了」这种假结论进报告');
  });

  it('环境事实不一致 ⇒ 缺席，而不是取并集', () => {
    const out = aggregateSamples(CASE, [
      sample(true, { models: ['A'], menuHash: 'm1' }),
      sample(true, { models: ['B'], menuHash: 'm1' }),
    ]);
    assert.equal(out.models, undefined, '两个模型 = 这批样本环境不稳，说「用了 A 和 B」是假的可比');
    assert.equal(out.menuHash, 'm1', '一致的字段照常写出来');
  });

  it('重复次数为 1 时原样返回，一个字段都不加', () => {
    const only = sample(true);
    assert.equal(aggregateSamples(CASE, [only]), only);
  });
});

describe('wilsonInterval', () => {
  it('没有样本 ⇒ 整个区间（什么都不知道），不是 0', () => {
    assert.deepEqual(wilsonInterval(0, 0), { low: 0, high: 1 });
  });

  it('全过时下界小于 1：样本不足就不该声称「确定 100%」', () => {
    const ci = wilsonInterval(3, 3);
    assert.ok(ci.high === 1);
    assert.ok(ci.low > 0 && ci.low < 1, `下界应在 (0,1) 内，实际 ${ci.low}`);
  });

  it('全挂时上界大于 0', () => {
    const ci = wilsonInterval(0, 3);
    assert.equal(ci.low, 0);
    assert.ok(ci.high > 0 && ci.high < 1);
  });

  it('永远不越界（正态近似在这里会算出负数）', () => {
    for (const [k, n] of [
      [0, 1],
      [1, 1],
      [0, 50],
      [50, 50],
      [1, 1000],
    ] as const) {
      const ci = wilsonInterval(k, n);
      assert.ok(ci.low >= 0 && ci.high <= 1, `k=${k} n=${n} 越界: ${ci.low}~${ci.high}`);
      assert.ok(ci.low <= ci.high);
    }
  });

  it('样本越多区间越窄', () => {
    const wide = wilsonInterval(18, 20);
    const narrow = wilsonInterval(180, 200);
    assert.ok(narrow.high - narrow.low < wide.high - wide.low);
  });
});

describe('significance（单侧精确检验）', () => {
  it('没有重复采样 ⇒ 不知道显著性，退回点估计', () => {
    const a = sampled([{ name: 'a', samples: 1, passed: 1 }]);
    const b = sampled([{ name: 'a', samples: 1, passed: 0 }]);
    assert.equal(significance(a, b, null), undefined);
  });

  it('两边采样数不同 ⇒ 拒绝计算（那是实验设计问题，不是统计问题）', () => {
    const a = sampled([{ name: 'a', samples: 2, passed: 2 }]);
    const b = sampled([{ name: 'a', samples: 3, passed: 1 }]);
    assert.equal(significance(a, b, null), undefined);
  });

  it('只比交集时按交集算（集合差异已由 case_set_changed 单独负责）', () => {
    // 此前这里直接返回 undefined，理由是「评测集变了才是信息」。但那条信息只在
    // `allowCaseSetChange` 没开时成立；放行之后还拒绝计算，等于 `--repeat` 白开
    const a = sampled([
      { name: 'a', samples: 3, passed: 3 },
      { name: 'b', samples: 3, passed: 3 },
    ]);
    const b = sampled([
      { name: 'a', samples: 3, passed: 0 },
      { name: 'b', samples: 3, passed: 3 },
    ]);
    const sig = significance(a, b, ['a']);
    assert.ok(sig !== undefined);
    assert.equal(sig.samples, 3);
    assert.equal(sig.baseRate, '3/3', '分子分母只算交集那条');
    assert.equal(sig.candRate, '0/3');
    assert.equal(sig.significant, true);
  });

  it('采样 2 次能算 z，但不足以判「不显著」⇒ 标 underpowered', () => {
    const a = sampled([{ name: 'a', samples: 2, passed: 2 }]);
    const b = sampled([{ name: 'a', samples: 2, passed: 1 }]);
    const sig = significance(a, b, null);
    assert.ok(sig !== undefined);
    assert.equal(sig.samples, 2);
    assert.equal(sig.underpowered, true, '2 次采样要如实说出「测不出来」');
    assert.equal(sig.significant, false);
    assert.equal(sig.minSamples, 3);
  });

  it('大样本的大幅下降 ⇒ 显著', () => {
    const rows = (passed: number) =>
      Array.from({ length: 20 }, (_, i) => ({ name: `c${i}`, samples: 3, passed }));
    const a = sampled(rows(3)); // 60/60
    const b = sampled(rows(2)); // 40/60
    const sig = significance(a, b, null);
    assert.ok(sig !== undefined);
    assert.equal(sig.significant, true, `z=${sig.z} 应显著`);
  });

  it('小样本的同样比例下降 ⇒ 不显著（这正是 --repeat 要解决的问题）', () => {
    const a = sampled([{ name: 'a', samples: 3, passed: 3 }]);
    const b = sampled([{ name: 'a', samples: 3, passed: 2 }]);
    const sig = significance(a, b, null);
    assert.ok(sig !== undefined);
    assert.equal(sig.significant, false, '3 个样本分不出 100% 与 67%');
  });

  it('0/3 → 2/3 不显著（这是它取代 z 检验的理由）', () => {
    // 旧实现用合并比例算标准误，在这个格子上给出 z=1.73「显著」，而精确单侧 p=0.20。
    // 若真实成功率 p=0.5，观测到 ≥2/3 的概率就是 50% —— 拿它当「修好了」等于抛硬币
    const a = sampled([{ name: 'a', samples: 3, passed: 0 }]);
    const b = sampled([{ name: 'a', samples: 3, passed: 2 }]);
    const sig = significance(a, b, null);
    assert.ok(sig !== undefined);
    assert.ok(sig.p > 0.19 && sig.p < 0.21, `精确 p 应约为 0.20，实际 ${sig.p}`);
    assert.equal(sig.significant, false);
    assert.equal(sig.improved, false, '「涨了 2/3」不是收益');
    assert.ok(sig.z > 1.6, 'z 仍然算得出来，但它不再参与判定');
  });

  it('3/3 → 0/3 在 n=3 上判显著（精确检验的离散边界）', () => {
    // 精确检验是离散的：n=3 时最极端的表 p 恰好 = 0.05。用严格小于，这个样本量上
    // 就永远没有任何表能判显著 —— 所以判据是 `p ≤ α`
    const a = sampled([{ name: 'a', samples: 3, passed: 3 }]);
    const b = sampled([{ name: 'a', samples: 3, passed: 0 }]);
    assert.equal(significance(a, b, null)?.significant, true);
  });

  it('两边都没变 ⇒ 不显著', () => {
    const a = sampled([{ name: 'a', samples: 3, passed: 3 }]);
    assert.equal(significance(a, a, null)?.significant, false);
  });

  it('三百样本的中等差异：与精确组合数逐位一致（这条会走等比缩放分支）', () => {
    // `fisherTail` 从下界往上递推权重，权重绝对值会顶到 double 上限，于是有
    // `w > 1e150` 时整体等比缩小的分支（以前那句注释写的是「上万次采样」，实测
    // 46.7% vs 53.3% 各 300 次采样就够 —— 峰值到这里正好越线一次）。
    //
    // 此前最重的用例是 60/60 vs 40/60，权重峰值 1.4e6，**这条分支一次都没被跑到**。
    // 它恰恰是唯一能在大样本上出数的路径：改坏的症状不是报错，而是 p 静默偏移，
    // 于是「显著 / 不显著」在门槛附近翻符号。
    const sig = significance(wide(140, 'A'), wide(160, 'B'), null);
    assert.ok(sig !== undefined);
    const exact = exactFisher(300, 140, 300, 160, 'less');
    assert.ok(
      Math.abs(sig.p - exact) / exact < 1e-12,
      `p=${sig.p} 与精确值 ${exact} 不符 —— 缩放分支改坏了数值`,
    );
    // 结论也要对：p 略大于 α（0.0604），不能因为数值误差被翻成「显著」
    assert.equal(sig.significant, false);
    assert.ok(sig.p > 0.06 && sig.p < 0.061, `p 应约为 0.0604，实际 ${sig.p}`);
  });
});

describe('gate × 重复采样', () => {
  it('不显著的下降 ⇒ 放行，但结论单独标出来（不是「没看出问题」）', () => {
    const base = sampled([
      { name: 'a', samples: 3, passed: 3 },
      { name: 'b', samples: 3, passed: 3 },
    ]);
    const cand = sampled([
      { name: 'a', samples: 3, passed: 2 },
      { name: 'b', samples: 3, passed: 3 },
    ]);
    const g = gate(base, cand);
    assert.equal(g.ok, true, '样本不足时不该否决');
    assert.equal(g.code, 'pass_rate_dropped_not_significant');
    assert.match(g.reason, /精确检验 p=\d\.\d+/);
    // 「不显著」必须带着分辨率与「要多少条用例」一起出现，否则会被读成「没退步」
    assert.match(g.reason, /可检出下限是 \d+\.\dpt/);
    assert.match(g.reason, /约需 \d+ 条用例/);
    assert.match(g.reason, /--repeat 只降测量噪声/, '采样不是扩大覆盖那条路');
  });

  it('显著的下降 ⇒ 照旧否决，理由里带次数', () => {
    const rows = (passed: number) =>
      Array.from({ length: 20 }, (_, i) => ({ name: `c${i}`, samples: 3, passed }));
    const g = gate(sampled(rows(3)), sampled(rows(2)));
    assert.equal(g.ok, false);
    assert.equal(g.code, 'pass_rate_dropped');
  });

  it('用例由过变挂仍然硬否决（过半判定已经平滑过抖动，不再看区间）', () => {
    const base = sampled([{ name: 'a', samples: 3, passed: 3 }]);
    const cand = sampled([{ name: 'a', samples: 3, passed: 1 }]);
    const g = gate(base, cand);
    assert.equal(g.ok, false);
    assert.equal(g.code, 'case_regression');
  });

  it('没有采样信息的老报告 ⇒ 旧判据原样生效（过→挂照旧硬否决）', () => {
    const report = (passed: boolean): EvalReport =>
      summarize([{ ...sample(passed), failures: passed ? [] : ['x'] }], 'A', 'main@1');
    const g = gate(report(true), report(false));
    // 顺带记一个逻辑事实：`samples === 1` 时「通过率下降」必然先命中 `case_regression`
    // （净减一条就说明有某条从过变挂），所以 `pass_rate_dropped` 在单次采样下不可达。
    // 显著性判定要求 samples ≥ 2，正是因为它只在重复采样才可能被用到
    assert.equal(g.code, 'case_regression', '没有样本量就不该假装知道噪声');
  });

  it('采样数不同 ⇒ 不做检验，退回点估计（两边调优不一致不是统计问题）', () => {
    const base = sampled([{ name: 'a', samples: 1, passed: 1 }]);
    // 加了 --repeat 之后，同一条用例 3 次里过 2 次仍算通过（过半），但通过率从 100% 掉到 67%
    const cand = sampled([{ name: 'a', samples: 3, passed: 2 }]);
    const g = gate(base, cand);
    assert.equal(g.code, 'pass_rate_dropped', '采样数不同时给不出可比区间，只能按点估计');
  });

  it('只比交集时通过率也走样本级（`--only` 下 --repeat 不再白开）', () => {
    const base = sampled([
      { name: 'a', samples: 3, passed: 3 },
      { name: 'b', samples: 3, passed: 3 },
    ]);
    const cand = sampled([
      { name: 'a', samples: 3, passed: 2 },
      { name: 'b', samples: 3, passed: 3 },
      // 只在候选里出现的用例：放行集合差异后，它不该进分母
      { name: 'c', samples: 3, passed: 0 },
    ]);
    const g = gate(base, cand, { allowCaseSetChange: true });
    // 交集两条：6/6 → 5/6 ⇒ -16.7pt。按用例级算只会得到 0（两条都还「通过」）
    assert.ok(Math.abs(g.passRateDelta + 1 / 6) < 1e-9, `实际 ${g.passRateDelta}`);
    assert.equal(g.onlyInCandidate.length, 1);
  });

  it('样本级下滑但布尔没翻 ⇒ 不否决，但写进 sampleRegressions', () => {
    const base = sampled([
      { name: 'a', samples: 3, passed: 3 },
      { name: 'b', samples: 3, passed: 3 },
    ]);
    const cand = sampled([
      { name: 'a', samples: 3, passed: 2 },
      { name: 'b', samples: 3, passed: 3 },
    ]);
    const g = gate(base, cand);
    assert.equal(g.ok, true, '3 次里挂 1 次不足以判退步');
    assert.deepEqual(g.sampleRegressions, ['a']);
    assert.match(g.reason, /样本级下滑/, '不能只在字段里躺着，理由里也要出现');
    assert.match(g.reason, /不算退步/);
  });

  it('布尔翻了的用例不重复计入 sampleRegressions', () => {
    const base = sampled([
      { name: 'a', samples: 3, passed: 3 },
      { name: 'b', samples: 3, passed: 3 },
    ]);
    const cand = sampled([
      { name: 'a', samples: 3, passed: 1 },
      { name: 'b', samples: 3, passed: 2 },
    ]);
    const g = gate(base, cand);
    assert.equal(g.code, 'case_regression');
    assert.deepEqual(g.sampleRegressions, ['b'], 'a 已经进 regressedCases 了');
  });
});

describe('统计分辨率（「没看出退步」的适用范围）', () => {
  it('significance 把设计一起带出来：几条用例、每条几次、能看见多大', () => {
    const base = sampled([
      { name: 'a', samples: 3, passed: 3 },
      { name: 'b', samples: 3, passed: 3 },
      { name: 'c', samples: 3, passed: 2 },
    ]);
    const cand = sampled([
      { name: 'a', samples: 3, passed: 2 },
      { name: 'b', samples: 3, passed: 3 },
      { name: 'c', samples: 3, passed: 2 },
    ]);
    const sig = significance(base, cand);
    assert.ok(sig !== undefined);
    assert.equal(sig.cases, 3, '样本数 9 不等于 9 条用例');
    assert.equal(sig.perCase, 3);
    // 8/9 在 p≈0.85 时最小可检出 41.8pt（评审 §1.4 的那个数）
    assert.ok(sig.mdd > 0.3 && sig.mdd < 0.55, `mdd 实际 ${sig.mdd}`);
  });

  it('「通过」后面挂上可检出下限 —— 否则「没看出问题」会被读成「确认没问题」', () => {
    const base = sampled([
      { name: 'a', samples: 3, passed: 3 },
      { name: 'b', samples: 3, passed: 3 },
      { name: 'c', samples: 3, passed: 2 },
    ]);
    const sig = significance(base, base);
    assert.ok(sig !== undefined);
    const g = gate(base, base);
    assert.equal(g.code, 'pass');
    // 数值与 `significance()` 同源：两处各算一遍，迟早一个改了另一个没改
    assert.ok(g.reason.includes(`可检出下限是 ${(sig.mdd * 100).toFixed(1)}pt`), g.reason);
    assert.match(g.reason, /3 条用例 × 3 次采样/);
    assert.match(g.reason, /不等于不存在/);
    // 3 条 × 3 次的设计看不见 40pt 以下的位移 —— 这是「没退步」真正的适用范围
    assert.ok(sig.mdd > 0.35 && sig.mdd < 0.45, `mdd 实际 ${sig.mdd}`);
  });

  it('设计够细（20 条 × 3 次）就不再多说一句 —— 附注只该出现在需要它的地方', () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({
      name: `c${i}`,
      samples: 3,
      passed: 3,
    }));
    const g = gate(sampled(rows), sampled(rows));
    assert.equal(g.code, 'pass');
    assert.doesNotMatch(g.reason, /可检出下限/);
  });

  it('否决不挂分辨率：否决是「看见了才说的」，分辨率低只让它更保守', () => {
    const base = sampled([{ name: 'a', samples: 3, passed: 3 }]);
    const cand = sampled([{ name: 'a', samples: 3, passed: 0 }]);
    const g = gate(base, cand);
    assert.equal(g.code, 'case_regression');
    assert.doesNotMatch(g.reason, /可检出下限/);
  });

  it('要看见的位移减半 ⇒ 需要的用例数翻四倍（mdd ∝ 1/√N）', () => {
    const d = { mdd: 0.4, cases: 3 };
    assert.equal(casesFor(0.2, d), 12);
    assert.equal(casesFor(0.4, d), 3, '正好是分辨率本身 ⇒ 现有条数就够');
    assert.equal(casesFor(0.1, d), 48);
  });

  it('两端比例不失真：全过时分辨率仍是一个有限数（半次伪计数）', () => {
    const base = sampled([{ name: 'a', samples: 3, passed: 3 }]);
    const sig = significance(base, base);
    assert.ok(sig !== undefined);
    assert.ok(Number.isFinite(sig.mdd) && sig.mdd > 0.1, `mdd 实际 ${sig.mdd}`);
  });
});

describe('summarize 的采样口径', () => {
  it('全部用例采样数一致才写 samples 与区间', () => {
    const r = sampled([
      { name: 'a', samples: 3, passed: 3 },
      { name: 'b', samples: 3, passed: 0 },
    ]);
    assert.equal(r.samples, 3);
    assert.equal(r.passRate, 0.5, '样本级微平均：3/6');
    assert.ok(r.passRateLow !== undefined && r.passRateHigh !== undefined);
  });

  it('各条采样数不一致 ⇒ 整体缺席（没有共同分母）', () => {
    const r = sampled([
      { name: 'a', samples: 3, passed: 2 },
      { name: 'b', samples: 1, passed: 1 },
    ]);
    assert.equal(r.samples, undefined);
    assert.equal(r.passRateLow, undefined);
  });

  it('采样数为 1 时通过率与用例级比值逐位相同（老口径不变）', () => {
    const r = sampled([
      { name: 'a', samples: 1, passed: 1 },
      { name: 'b', samples: 1, passed: 0 },
    ]);
    assert.equal(r.passRate, r.passed / r.total);
  });
});

describe('行为读数在重复采样下不能丢', () => {
  it('toolCalls / compactions 求和，peakContextTokens 取最大', () => {
    const out = aggregateSamples(CASE, [
      sample(true, { toolCalls: 2, compactions: 1, peakContextTokens: 900 }),
      sample(true, { toolCalls: 3, compactions: 0, peakContextTokens: 1200 }),
    ]);
    assert.equal(out.toolCalls, 5);
    assert.equal(out.compactions, 1);
    // 峰值不是「总共看过多少上下文」，相加没有意义
    assert.equal(out.peakContextTokens, 1200);
  });

  it('任一份没读数 ⇒ 整体缺席（当 0 相加会得到「变少了」）', () => {
    const out = aggregateSamples(CASE, [sample(true, { toolCalls: 2 }), sample(true)]);
    assert.equal(out.toolCalls, undefined);
    assert.equal('toolCalls' in out, false);
  });

  it('全部缺席就全部不出现，而不是写一串 0', () => {
    const out = aggregateSamples(CASE, [sample(true), sample(true)]);
    assert.equal('toolCalls' in out, false);
    assert.equal('compactions' in out, false);
    assert.equal('peakContextTokens' in out, false);
  });
});
