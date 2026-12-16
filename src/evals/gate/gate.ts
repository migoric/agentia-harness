import { usd } from '../../util/usd.js';
import { brokenSamplesOf, unmeasuredOf, validSamplesOf } from '../run/broken.js';
import type { EvalReport } from '../types.js';
import { compareFacts } from './compare.js';
import type { GateOptions, GateResult } from './gate-types.js';
import { casesFor, designOf, detectionOf, pt, REPORTABLE_MDD } from './power.js';
import { MIN_SIGNIFICANCE_SAMPLES, significance, significanceLabel } from './significance.js';
import { sliceGateOf } from './slices.js';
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
    decidedNoteOf(baseline, candidate),
    brokenNoteOf(baseline, candidate),
    resolutionNoteOf(verdict, baseline, candidate),
  ].filter((s): s is string => s !== undefined);
  return notes.length === 0
    ? verdict
    : { ...verdict, reason: `${verdict.reason}；${notes.join('；')}` };
}

/**
 * 「这份结论的适用范围」—— 只挂在**声称没有退步**的那两条结论上。
 *
 * 正向否决不需要它：否决是「看见了才说的」，分辨率低只会让它更保守。需要它的恰好是
 * 两个 `ok: true` 且非 `pass` 的 code —— `pass` 与 `case_regression_flaky`。它们说的
 * 是「没看出问题」，而「没看出」的范围由这份设计的分辨率决定；不写出来，它会被读成
 * 「确认没问题」，下一轮就去改提示词，而真正该做的是加用例。
 *
 * 门槛 `REPORTABLE_MDD` 之上的结论才挂：设计已经能看见 8pt 时，再补一句「只能看见
 * 8pt」只是把真正要读的那句话稀释掉。
 */
function resolutionNoteOf(
  v: GateResult,
  baseline: EvalReport,
  candidate: EvalReport,
): string | undefined {
  if (v.code !== 'pass' && v.code !== 'case_regression_flaky') return undefined;
  // 早停/`--only` 让两边用例数不同时按交集算 —— 分辨率是「比了的那几条」的属性
  const shared = v.sameCaseSet === false ? intersectionOf(baseline, candidate) : null;
  const d = detectionOf(baseline, candidate, shared);
  if (d === undefined || d.mdd < REPORTABLE_MDD) return undefined;
  return (
    `这份设计（${designOf(d)}）的可检出下限是 ${pt(d.mdd)} —— ` +
    '比它小的差异没有被观测到，不等于不存在'
  );
}

/** 两份报告同名的用例（保持基线顺序）；`resolutionNoteOf` 只在集合不同时用它 */
function intersectionOf(baseline: EvalReport, candidate: EvalReport): readonly string[] {
  const inCand = new Set(candidate.cases.map((c) => c.name));
  return baseline.cases.map((c) => c.name).filter((n) => inCand.has(n));
}

/**
 * 提前收工的附注 —— 挂在这份结论上，因为「只比了几条」是结论的**前提**。
 *
 * 不打这句的后果是可预见的：一份 holdout 报告少了 1 条用例，读的人会以为那一批
 * 本来就只有 1 条，于是「无回归」被当成「这一族都验过了」。
 */
function decidedNoteOf(baseline: EvalReport, candidate: EvalReport): string | undefined {
  const parts = [baseline, candidate]
    .map((r) =>
      r.skipped === undefined || r.skipReason !== 'decided'
        ? ''
        : `${r === baseline ? '基线' : '候选'}少跑 ${r.skipped} 条`,
    )
    .filter((s) => s !== '');
  if (parts.length === 0) return undefined;
  return `${parts.join('、')}（判定已定，提前收工）—— 只比了跑过的那几条`;
}

/** 样本级下滑的附注 —— 措辞必须说清「这不是否决」，否则会被读成第二个诊断结论 */
function sampleNoteOf(dropped: readonly string[]): string | undefined {
  if (dropped.length === 0) return undefined;
  return (
    `另有 ${dropped.length} 条用例样本级下滑但未过半（${dropped.join(', ')}）—— ` +
    '不算退步，但这是下一轮先看的地方'
  );
}

/**
 * 崩掉的采样 —— 它们**不在分母里**，这件事必须写进结论。
 *
 * 排除是对的（端点 401 不是资产的成绩），但它改写了两边的分母：候选这一轮崩了 3 次，
 * 它的通过率就只代表「跑成的那些」。不说这句话，读者会拿一个 4/4 去比一个 9/9，
 * 而前者的 4 次里可能恰好跳过了最难的那条。数字本身没错，缺的是它的适用范围。
 *
 * 与其它附注同一条纪律：挂在**每一条**结论上（通过和否决都算），而不是只在出问题时
 * 提一句 —— 一份「通过」的结论比一份「否决」更需要说明它凭哪几个数通过。
 */
function brokenNoteOf(baseline: EvalReport, candidate: EvalReport): string | undefined {
  const inCand = new Set(candidate.cases.map((c) => c.name));
  const inBase = new Set(baseline.cases.map((c) => c.name));
  const b = brokenSide(baseline, inCand);
  const c = brokenSide(candidate, inBase);
  if (b.count === 0 && c.count === 0) return undefined;
  const part = (n: number, name: string): string[] => (n === 0 ? [] : [`${name} ${n} 次`]);
  const who = [...part(b.count, '基线'), ...part(c.count, '候选')].join('、');
  const names = [...new Set([...b.cases, ...c.cases])];
  const listed = names.slice(0, 3).join(', ') + (names.length > 3 ? ` 等 ${names.length} 条` : '');
  return (
    `${who}采样没跑起来（stopReason=error/threw/timeout，涉及 ${listed}），` +
    '已从通过率的分母里排除 —— 那是机器没交付结果，不是答错；' +
    '排除后的通过率只代表「真跑成的那些」'
  );
}

/** 一侧在**同名用例**上崩了几次、涉及哪几条 */
function brokenSide(r: EvalReport, other: ReadonlySet<string>): Filtered {
  const cases: string[] = [];
  let count = 0;
  for (const c of r.cases) {
    if (!other.has(c.name)) continue;
    const n = brokenSamplesOf(c);
    if (n === 0) continue;
    count += n;
    if (!cases.includes(c.name)) cases.push(c.name);
  }
  return { count, cases };
}

interface Filtered {
  readonly count: number;
  readonly cases: readonly string[];
}

/**
 * 业务域切片退步 → 否决结论的 reason 与标签（不做判定则返回 `undefined`）。
 *
 * 从 `gateCore` 拆出（函数 200 行守卫）：它与通过率判定无关，是独立的一条硬判据。
 */
function sliceVerdictOf(
  baseline: EvalReport,
  candidate: EvalReport,
  shared: readonly string[] | null,
  opts: GateOptions,
): { readonly reason: string; readonly sliceRegressions: readonly string[] } | undefined {
  if (opts.sliceGate === false) return undefined;
  const slices = sliceGateOf(baseline, candidate, shared, {
    ...(opts.sliceMinCases !== undefined ? { minCases: opts.sliceMinCases } : {}),
    ...(opts.alpha !== undefined ? { alpha: opts.alpha } : {}),
  });
  if (slices === undefined || slices.regressed.length === 0) return undefined;
  const detail = slices.regressed
    .map(
      (r) =>
        `${r.tag} ${(r.baseRate * 100).toFixed(0)}% → ${(r.candRate * 100).toFixed(0)}%` +
        `（${r.cases} 条用例，${r.method === 'exact' ? '配对精确检验' : '配对置换检验'} p=${r.p.toFixed(3)}）`,
    )
    .join('；');
  const threshold = slices.regressed[0]?.threshold ?? 0;
  return {
    sliceRegressions: slices.regressed.map((r) => r.tag),
    reason:
      `业务域切片退步（${slices.tested} 个切片做了 Bonferroni 校正，阈值 ${threshold.toFixed(4)}）：` +
      `${detail} —— 全局通过率没变差时，退步也可能只长在一个域里`,
  };
}

function gateCore(baseline: EvalReport, candidate: EvalReport, opts: GateOptions = {}): GateResult {
  const maxTokenGrowth = opts.maxTokenGrowth ?? 0.1;
  // 摊平两份报告（分母、交集、采样视图、成本口径）在 `compare.ts` —— 那 110 行
  // 一行判定都没有，混在这里会让「判据是什么」要翻到第 110 行才看见
  const f = compareFacts(baseline, candidate);
  const { common, setIssue, rateUnit, scopeNote, candCost, baseCost, baseRate, candRate } = f;
  const { regressedCases, fixedCases } = common;
  const { passRateDelta, tokenDelta, costDelta, cand, shared } = f;

  // 被预算截断的报告不是完整样本。判在 `case_set_changed` **之前**，因为下一步相反：
  // 那一条要「重跑基线」，这一条要「加预算」—— 混成一个结论，人会去重跑一份同样
  // 会被截断的基线，然后困惑为什么还是这个结果。
  //
  // **「判定已定」的早停不算预算截断**（`skipReason: 'decided'`）：留出集首条用例已经
  // 塌到 0/N，剩下的用例不可能把结论翻回来（留出集只能否决）。把它判成 incomplete，
  // 人照着提示去加预算重跑，会得到一个一模一样的结论 —— 而那份钱正是早停要省的。
  const budgetStop = [baseline, candidate].filter(
    (r) => r.skipped !== undefined && r.skipReason !== 'decided',
  );
  const truncated = budgetStop
    .map((r) => `${r === baseline ? '基线' : '候选'}少跑 ${r.skipped} 条`)
    .join('、');
  if (truncated !== '') {
    return {
      ...common,
      ok: false,
      code: 'incomplete',
      reason:
        `${truncated}（预算耗尽）—— 这份报告的通过率分母不是你要的那个，「变好还是变差」` +
        '无从谈起。加预算（或缩小 --only）重跑之后再比；不要重跑基线，那会得到同一份被截断的报告',
    };
  }

  // 早停的那一侧必然比另一侧少几条用例，于是 `sameCaseSet` 是 false。那不是
  // 「判定标准变了」（指纹那一层仍在管这件事），按交集比才是这里唯一有意义的口径
  const decidedStop = baseline.skipReason === 'decided' || candidate.skipReason === 'decided';

  if (common.sameCaseSet === false && opts.allowCaseSetChange !== true && !decidedStop) {
    return {
      ...common,
      ok: false,
      code: 'case_set_changed',
      reason:
        `两次跑分的用例集不一致：${setIssue} —— 通过率的分母与判定标准可能都不是同一个，` +
        '「变好还是变差」无从谈起。重跑基线，或显式只比交集',
    };
  }
  // 实际比对的用例一条都没有 —— 此时连分母都不存在
  if (f.compared.length === 0) {
    return {
      ...common,
      ok: false,
      code: 'not_comparable',
      reason: `两份报告没有同名用例（${setIssue}）—— 无从比较`,
    };
  }
  /*
   * 「一条用例在所有采样里都没跑成」不是通过率问题，是没有读数。
   *
   * 判在回归与非显著之前，因为它的处置既不是「修资产」也不是「加用例」：先去查端点、
   * 凭据、超时。两种处理都会错得很具体 ——
   * - 算成失败：候选侧一次端点 500 就能否掉一条真修好了的改动（`rsi` 里那是一条
   *   真金白银换来的候选）；
   * - 算成通过：候选恰好崩在被改坏的那条上，门会「通过」一条把真回归洗掉的改动。
   *
   * 只在有逐样本结构时判（`unmeasuredOf` 的第三条边界）：老报告里一次 `error`
   * 就是它全部的读数，把它判成无从比较会让每一份历史报告都无法比对。
   */
  const blind = f.compared.filter((n) => {
    const b = f.base.get(n);
    const c = f.cand.get(n);
    return (b !== undefined && unmeasuredOf(b)) || (c !== undefined && unmeasuredOf(c));
  });
  if (blind.length > 0) {
    const side = (r: EvalReport, name: string): string => {
      const n = r.cases.filter((c) => blind.includes(c.name) && unmeasuredOf(c)).length;
      return n === 0 ? '' : `${name} ${n} 条`;
    };
    const where = [side(baseline, '基线'), side(candidate, '候选')]
      .filter((s) => s !== '')
      .join('、');
    return {
      ...common,
      ok: false,
      code: 'not_comparable',
      reason:
        `有 ${blind.length} 条用例的所有采样都没跑起来（${blind.join(', ')}；${where}）` +
        '—— 那是「没有读数」，不是「没通过」。先查端点、凭据与超时再比：' +
        '把它算成失败会否掉一条根本没被测量的改动，算成通过会把真回归洗掉',
    };
  }
  // 历史知识（哪些用例本来就在抖）在这一条上改写结论 —— 判定在 `verdict.ts` 里
  if (regressedCases.length > 0) {
    // 「抖过」不足以豁免「这次一次都没过」：候选里 0/N（N 达到显著下限）说明这条用例
    // 在新资产下根本不再成立，把它当噪声放过会把有害改动写进账本。
    //
    // N 用**跑成的**采样数：崩掉的那些没有读数，0/3 里若有一次是端点超时，真实观测
    // 只有两次 —— 拿 3 当分母会把「没测到」升级成「塌了」。
    const collapsed = new Set(
      regressedCases.filter((n) => {
        const c = cand.get(n);
        if (c === undefined) return false;
        const valid = validSamplesOf(c) ?? 1;
        const passed = c.passedSamples ?? (c.passed ? 1 : 0);
        return valid >= MIN_SIGNIFICANCE_SAMPLES && passed === 0;
      }),
    );
    return regressionVerdict(common, regressedCases, opts.flaky, collapsed);
  }
  // 业务域切片退步（Bonferroni 校正后的配对检验，见 slices.ts）—— 查在按通过率
  // 分支之前：全局可能持平甚至微涨，但病只长在一个域里
  const slice = sliceVerdictOf(baseline, candidate, shared, opts);
  if (slice !== undefined) {
    return { ...common, ok: false, code: 'slice_regression', ...slice };
  }
  if (passRateDelta < 0) {
    const sig = significance(baseline, candidate, shared, opts.alpha ?? 0.05);
    if (sig !== undefined && !sig.significant) {
      // 有重复采样、但下降没达到显著 ⇒ 不否决。
      //
      // 这是整条门里唯一「看见了退步却放行」的分支，所以理由必须写成可以被复核的
      // 一句话，而不是「噪声」两个字：给出两边的次数、采样数、p 值，**以及这份设计
      // 的分辨率**。最后那一项是 2026-12-03 补的 —— 没有它，「p=0.62 不显著」会被
      // 读成「确认没退步」，而 3 条 × 3 次的设计只能看见 42pt 的位移；同一句话在
      // 有分辨率之后才变成数据支持的那句：「小于 42pt 的差异这次没有被观测到」。
      //
      // 采样量低于判显著的下限时**不给 p 值**：那个数算得出来，但它撑不起
      // 「不显著」这个结论（见 `MIN_SIGNIFICANCE_SAMPLES`）—— 写出来会被人当成判据。
      const design = `${sig.cases} 条用例 × ${sig.perCase} 次采样`;
      const why = sig.underpowered
        ? `但各采样只有 ${sig.samples} 次，低于判显著的下限 ${sig.minSamples} —— ` +
          '这次下降既不能判退步、也证明不了没问题，按点估计放行并记录'
        : `但${significanceLabel(sig)} p=${sig.decisionP.toFixed(3)}（需 ≤${(opts.alpha ?? 0.05).toFixed(2)}），这次下降在噪声水平之内`;
      const need = casesFor(Math.abs(passRateDelta), sig);
      return {
        ...common,
        ok: true,
        code: 'pass_rate_dropped_not_significant',
        reason:
          `通过率下降 ${(Math.abs(passRateDelta) * 100).toFixed(1)}pt（${sig.baseRate} → ${sig.candRate}，` +
          `${why}。这份设计（${design}）的可检出下限是 ${pt(sig.mdd)}；要让它成为判据，` +
          `得让设计看见这个量级 —— 约需 ${need} 条用例（加 --repeat 只降测量噪声，不加覆盖）`,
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
  if (shared !== null) parts.push(`只比对 ${shared.length} 条同名用例（${f.setDiff}）`);
  return {
    ...common,
    ok: true,
    code: 'pass',
    reason: parts.length > 0 ? parts.join('，') : '无变化',
  };
}
