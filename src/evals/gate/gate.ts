import { sameModelSet } from '../../run/probe/model-read.js';
import { usd } from '../../util/usd.js';
import type { EvalReport } from '../types.js';
import type { GateOptions, GateResult } from './gate-types.js';
import { modelNoteOf, modelSetOf } from './model-note.js';
import { sampleView } from './sample-view.js';
import { MIN_SIGNIFICANCE_SAMPLES, significance } from './significance.js';
import { regressionVerdict } from './verdict.js';

/**
 * 回归门 —— RSI 唯一的「否决权」。
 *
 * 判据表与每个字段的读法在 `gate-types.ts`（那是**契约**，跟报告格式一起演化）。
 * 这里只留判定本身，三条纪律：
 *
 * 1. **字典序 + 硬否决**，不是加权总分 —— 权重随手一调就能让任何结论成立。
 * 2. **口径只有一把尺子**：通过率高低的分子分母在「全集」与「只比交集」两条路径上
 *    必须同源。此前全集走样本级（报告的 `passRate`）、交集走用例级，于是同一个
 *    `--repeat 3` 在 `--only` 下白跑 —— 数字看起来一样，含义已经换了。
 * 3. **不否决也要说出来**：样本级下滑但没过半判定的用例进 `sampleRegressions`，
 *    它们不会被平均掉，只是不改变结论。
 */
export type { GateOptions, GateResult } from './gate-types.js';

export function gate(
  baseline: EvalReport,
  candidate: EvalReport,
  opts: GateOptions = {},
): GateResult {
  const verdict = gateCore(baseline, candidate, opts);
  // 附注必须挂在**每一条**结论上（通过和否决都算）：它们是「这份结论能不能当结论」
  // 的前提，而不是只在出问题时才提一句的备注。包在唯一出口上，才不会新增分支时漏掉
  const notes = [
    verdict.tagImpact,
    verdict.modelNote,
    sampleNoteOf(verdict.sampleRegressions ?? []),
  ].filter((s): s is string => s !== undefined);
  return notes.length === 0
    ? verdict
    : { ...verdict, reason: `${verdict.reason}；${notes.join('；')}` };
}

/** 样本级下滑的附注 —— 措辞必须说清「这不是否决」，否则会被读成第二个诊断结论 */
function sampleNoteOf(dropped: readonly string[]): string | undefined {
  if (dropped.length === 0) return undefined;
  return (
    `另有 ${dropped.length} 条用例样本级下滑但未过半（${dropped.join(', ')}）—— ` +
    '不算退步，但这是下一轮先看的地方'
  );
}

function gateCore(baseline: EvalReport, candidate: EvalReport, opts: GateOptions = {}): GateResult {
  const maxTokenGrowth = opts.maxTokenGrowth ?? 0.1;
  const base = new Map(baseline.cases.map((c) => [c.name, c]));
  const cand = new Map(candidate.cases.map((c) => [c.name, c]));

  const regressedCases = [...base.values()]
    .filter((b) => b.passed && cand.get(b.name)?.passed === false)
    .map((b) => b.name)
    .sort();
  const fixedCases = [...base.values()]
    .filter((b) => !b.passed && cand.get(b.name)?.passed === true)
    .map((b) => b.name)
    .sort();

  // 用例集差异：这三种情况都让「通过率」不再是同一个比值（分母变了）
  const onlyInBaseline = [...base.keys()].filter((n) => !cand.has(n)).sort();
  const onlyInCandidate = [...cand.keys()].filter((n) => !base.has(n)).sort();
  const namesEqual = onlyInBaseline.length === 0 && onlyInCandidate.length === 0;
  const fpB = baseline.caseFingerprint;
  const fpC = candidate.caseFingerprint;
  const sameCaseSet: boolean | undefined = !namesEqual
    ? false
    : fpB !== undefined && fpC !== undefined
      ? // 名字相同但指纹不同 = 断言/任务被改过，判定标准已经不是同一个
        fpB === fpC
      : undefined; // 老报告没有指纹：只能确认名字相同，断言是否一致「不知道」

  // 集合不同时只统计交集 —— 否则「新加的用例候选没做」会被算成通过率下降
  const shared = namesEqual ? null : [...base.keys()].filter((n) => cand.has(n)).sort();
  const compared = shared ?? [...base.keys()].sort();

  // 口径：两边都有逐条采样数时一律样本级（与报告的 `passRate` 同源），否则退回用例级。
  // 布尔翻了的用例已由 `regressedCases` / `fixedCases` 记着，不重复算「下滑」
  const sv = sampleView(baseline, candidate, compared, [...regressedCases, ...fixedCases]);
  const passRateDelta =
    sv !== undefined
      ? sv.delta
      : shared === null
        ? candidate.passRate - baseline.passRate
        : caseRateDelta(base, cand, compared);

  // token/成本也要在**同一批用例**上比：集合变了还比总和，等于拿「多了几条用例的开销」
  // 当成「这条用例变贵了」。成本还要求两边每个被比对的用例都有读数。
  const baseTokens = compared.reduce((sum, n) => sum + (base.get(n)?.tokens ?? 0), 0);
  const candTokens = compared.reduce((sum, n) => sum + (cand.get(n)?.tokens ?? 0), 0);
  const tokenDelta = ratioDelta(baseTokens, candTokens);
  const costUsable =
    compared.length > 0 &&
    compared.every((n) => base.get(n)?.costUsd !== undefined) &&
    compared.every((n) => cand.get(n)?.costUsd !== undefined);
  const costDelta = costUsable
    ? ratioDelta(
        compared.reduce((sum, n) => sum + (base.get(n)?.costUsd ?? 0), 0),
        compared.reduce((sum, n) => sum + (cand.get(n)?.costUsd ?? 0), 0),
      )
    : undefined;
  const costBasis: 'cost' | 'tokens' = costDelta === undefined ? 'tokens' : 'cost';
  const sameAssets = baseline.assetFingerprint === candidate.assetFingerprint;
  // 判据单位是**集合**：配了 fallback 链之后一次 run 内部就可能换模型，单值判据会
  // 得出「两边都是 A ⇒ 可比」的假结论（候选降级过、基线没降级）。老报告没有集合时才
  // 退回 `model` 单值 —— 那条路仍然可用，只是看不见降级
  const setB = modelSetOf(baseline);
  const setC = modelSetOf(candidate);
  const sameModel = setB !== undefined && setC !== undefined ? sameModelSet(setB, setC) : undefined;
  const modelNote = modelNoteOf(baseline, candidate, sameModel);
  // 回归落在哪些业务域 —— 只做归因，不做判据（见 GateResult.tagImpact）
  const tagImpact = tagImpactOf(regressedCases, base);

  const common = {
    regressedCases,
    fixedCases,
    passRateDelta,
    tokenDelta,
    costDelta,
    costBasis,
    sameAssets,
    sameCaseSet,
    onlyInBaseline,
    onlyInCandidate,
    sameModel,
    modelNote,
    sampleRegressions: sv?.dropped ?? [],
    tagImpact,
    sameAgent: baseline.agent === candidate.agent,
  } as const;

  const setDiff = caseSetDiff(onlyInBaseline, onlyInCandidate);
  // 名字全同却判定「集合变了」只可能是指纹不同（任务或断言被改过）—— 此时说
  // 「仅基线有 0 条，仅候选有 0 条」等于什么都没说
  const setIssue =
    onlyInBaseline.length === 0 && onlyInCandidate.length === 0
      ? '用例名相同，但任务或断言被改过'
      : setDiff;
  // 结论里的分子分母要跟着「实际比了哪些用例」走，否则读起来像整份评测集都过了。
  // 样本级视图可用时用采样次数：那是报告 `passRate` 的那个口径，两边必须一致
  const baseRate =
    sv !== undefined
      ? `${sv.base.passed}/${sv.base.total}`
      : shared === null
        ? `${baseline.passed}/${baseline.total}`
        : sharedPassed(base, compared);
  const candRate =
    sv !== undefined
      ? `${sv.cand.passed}/${sv.cand.total}`
      : shared === null
        ? `${candidate.passed}/${candidate.total}`
        : sharedPassed(cand, compared);
  const scopeNote = shared === null ? '' : '，只算同名用例';
  const rateUnit = sv !== undefined ? '（按采样次数）' : '';
  const baseCost = compared.reduce((sum, n) => sum + (base.get(n)?.costUsd ?? 0), 0);
  const candCost = compared.reduce((sum, n) => sum + (cand.get(n)?.costUsd ?? 0), 0);

  if (sameCaseSet === false && opts.allowCaseSetChange !== true) {
    return {
      ...common,
      ok: false,
      code: 'case_set_changed',
      reason:
        `两次跑分的用例集不一致：${setIssue} —— 通过率的分母与判定标准可能都不是同一个，` +
        '「变好还是变差」无从谈起。重跑基线，或显式只比交集',
    };
  }
  if (compared.length === 0) {
    return {
      ...common,
      ok: false,
      code: 'not_comparable',
      reason: `两份报告没有同名用例（${setIssue}）—— 无从比较`,
    };
  }
  // 历史知识（哪些用例本来就在抖）在这一条上改写结论 —— 判定在 `verdict.ts` 里
  if (regressedCases.length > 0) {
    // 「抖过」不足以豁免「这次一次都没过」：候选里 0/N（N 达到显著下限）说明这条用例
    // 在新资产下根本不再成立，把它当噪声放过会把有害改动写进账本
    const collapsed = new Set(
      regressedCases.filter((n) => {
        const c = cand.get(n);
        if (c === undefined) return false;
        const samples = c.samples ?? 1;
        const passed = c.passedSamples ?? (c.passed ? 1 : 0);
        return samples >= MIN_SIGNIFICANCE_SAMPLES && passed === 0;
      }),
    );
    return regressionVerdict(common, regressedCases, opts.flaky, collapsed);
  }
  if (passRateDelta < 0) {
    const sig = significance(baseline, candidate, shared);
    if (sig !== undefined && !sig.significant) {
      // 有重复采样、但下降没达到显著 ⇒ 不否决。
      //
      // 这是整条门里唯一「看见了退步却放行」的分支，所以理由必须写成可以被复核的
      // 一句话，而不是「噪声」两个字：给出两边的次数、采样数、z 值。读的人要能立刻
      // 判断「是我该加 --repeat，还是这条真的没退步」。
      //
      // 采样量低于判显著的下限时**不给 z 值**：那个数在 n=2 时算得出来，但它撑不起
      // 「不显著」这个结论（见 `MIN_SIGNIFICANCE_SAMPLES`）—— 写出来会被人当成判据。
      const why = sig.underpowered
        ? `各采样 ${sig.samples} 次，低于判显著的下限 ${sig.minSamples} —— 这次下降既不能` +
          '判退步、也证明不了没问题，按点估计放行并记录'
        : `但统计上不足以判为退步（单侧 z=${sig.z.toFixed(2)}，未过 -1.645）—— ` +
          '按通过处理，下降已记录';
      return {
        ...common,
        ok: true,
        code: 'pass_rate_dropped_not_significant',
        reason:
          `通过率下降 ${(Math.abs(passRateDelta) * 100).toFixed(1)}pt（${sig.baseRate} → ${sig.candRate}，` +
          `${why}。想让它成为判据就把 --repeat 加大到 ${Math.max(sig.minSamples, sig.samples + 1)}+`,
      };
    }
    return {
      ...common,
      ok: false,
      code: 'pass_rate_dropped',
      // `Math.abs`：`passRateDelta` 本身带负号，与「下降」连写会输出「下降 -33.3pt」
      reason: `通过率下降 ${(Math.abs(passRateDelta) * 100).toFixed(1)}pt（${baseRate} → ${candRate}${scopeNote}${rateUnit}）`,
    };
  }
  if (passRateDelta === 0) {
    const maxCostGrowth = opts.maxCostGrowth ?? maxTokenGrowth;
    if (costDelta !== undefined && costDelta > maxCostGrowth) {
      return {
        ...common,
        ok: false,
        code: 'cost_regression',
        reason:
          `通过率没变（${(candidate.passRate * 100).toFixed(1)}%）但成本涨了 ${(costDelta * 100).toFixed(1)}%` +
          `（${usd(baseCost)} → ${usd(candCost)}，阈值 ${(maxCostGrowth * 100).toFixed(0)}%${scopeNote}）`,
      };
    }
    if (costDelta === undefined && tokenDelta > maxTokenGrowth) {
      return {
        ...common,
        ok: false,
        code: 'token_regression',
        reason:
          `通过率没变（${(candidate.passRate * 100).toFixed(1)}%）但 token 涨了 ${(tokenDelta * 100).toFixed(1)}%` +
          `（阈值 ${(maxTokenGrowth * 100).toFixed(0)}%；成本不可比，按 token 判）`,
      };
    }
  }

  const parts: string[] = [];
  if (fixedCases.length > 0) parts.push(`修好 ${fixedCases.length} 条（${fixedCases.join(', ')}）`);
  if (passRateDelta > 0) parts.push(`通过率 +${(passRateDelta * 100).toFixed(1)}pt`);
  if (costDelta !== undefined && costDelta !== 0) {
    parts.push(`成本 ${costDelta > 0 ? '+' : ''}${(costDelta * 100).toFixed(1)}%`);
  } else if (costDelta === undefined && tokenDelta !== 0) {
    parts.push(`token ${tokenDelta > 0 ? '+' : ''}${(tokenDelta * 100).toFixed(1)}%`);
  }
  // 比了交集就必须说出来，否则「通过」会被读成「整份评测集都过了」
  if (shared !== null) parts.push(`只比对 ${shared.length} 条同名用例（${setDiff}）`);
  return {
    ...common,
    ok: true,
    code: 'pass',
    reason: parts.length > 0 ? parts.join('，') : '无变化',
  };
}

/** 用例级通过率差 —— 只在拿不到采样数（老报告 / 单次采样）时用 */
function caseRateDelta(
  base: ReadonlyMap<string, { readonly passed: boolean }>,
  cand: ReadonlyMap<string, { readonly passed: boolean }>,
  names: readonly string[],
): number {
  if (names.length === 0) return 0;
  const b = names.filter((n) => base.get(n)?.passed === true).length;
  const c = names.filter((n) => cand.get(n)?.passed === true).length;
  return c / names.length - b / names.length;
}

/** 增幅；基线为 0 时只能区分「还是 0」与「不是 0」 */
function ratioDelta(baseValue: number, candValue: number): number {
  if (baseValue === 0) return candValue === 0 ? 0 : 1;
  return candValue / baseValue - 1;
}

/**
 * 变失败的用例落在哪些域。
 *
 * 用**基线的**标签而不是候选的：报告的可比性判据已经保证用例集一致（除非显式放行），
 * 而即便放行，「原来属于物流、现在改标成售后」也不是一次业务域上的退步 —— 用基线
 * 的标签才回答得了「这次回归打在哪个域上」。
 */
function tagImpactOf(
  regressed: readonly string[],
  base: ReadonlyMap<string, { readonly tags?: readonly string[] | undefined }>,
): string | undefined {
  if (regressed.length === 0) return undefined;
  const counts = new Map<string, number>();
  for (const name of regressed) {
    for (const tag of base.get(name)?.tags ?? []) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  if (counts.size === 0) return undefined;
  const parts = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tag, n]) => `${tag}(${n})`);
  return `受影响业务域：${parts.join('、')}`;
}

function caseSetDiff(baselineOnly: readonly string[], candidateOnly: readonly string[]): string {
  const parts: string[] = [];
  if (baselineOnly.length > 0) parts.push(`仅基线有：${baselineOnly.join(', ')}`);
  if (candidateOnly.length > 0) parts.push(`仅候选有：${candidateOnly.join(', ')}`);
  return parts.join('；');
}

function sharedPassed(
  cases: ReadonlyMap<string, { readonly passed: boolean }>,
  names: readonly string[],
): string {
  const passed = names.filter((n) => cases.get(n)?.passed === true).length;
  return `${passed}/${names.length}`;
}
