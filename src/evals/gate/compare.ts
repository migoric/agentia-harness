/**
 * 把两份报告摊成「可以判定的东西」—— 从 `gate.ts` 拆出（单定义 200 行守卫）。
 *
 * 为什么值得单独一个文件：`gateCore` 里前 110 行**一行判定都没有**，全是在算
 * 分母、交集、采样视图、成本口径。它们与后面的字典序判定混在一个函数里时，
 * 读的人要到第 110 行才看见第一个 `if` —— 而「这个门的判据是什么」正是读者来的目的。
 *
 * 拆的边界也只有一条：**这里不产生结论**。所有 `ok` / `code` / `reason` 都留在
 * `gate.ts`；这里只回答「两边的事实各自是什么」。
 */

import { sameModelSet } from '../../run/probe/model-read.js';
import { passedValid, unmeasuredOf, validSamplesOf } from '../run/broken.js';
import type { CaseResult, EvalReport } from '../types.js';
import type { GateResult } from './gate-types.js';
import { modelNoteOf, modelSetOf } from './model-note.js';
import { sampleView } from './sample-view.js';

/** `gateCore` 里每条分支都会 spread 进结果的那批事实 */
export type CommonFacts = Omit<GateResult, 'ok' | 'code' | 'reason'>;

export interface Comparison {
  /** 直接进 `GateResult` 的事实（每条分支都 `...common`） */
  readonly common: CommonFacts;
  /** 用例集差异的一句话（`case_set_changed` / `not_comparable` 的理由里要用） */
  readonly setIssue: string;
  /** 只比交集时那句「仅基线有 / 仅候选有」 */
  readonly setDiff: string;
  readonly baseRate: string;
  readonly candRate: string;
  /** 非空 = 只比了交集，理由里必须说出来 */
  readonly scopeNote: string;
  readonly rateUnit: string;
  readonly baseCost: number;
  readonly candCost: number;
  readonly passRateDelta: number;
  readonly tokenDelta: number;
  readonly costDelta: number | undefined;
  readonly base: ReadonlyMap<string, CaseResult>;
  readonly cand: ReadonlyMap<string, CaseResult>;
  /** 交集；`null` = 两边用例名完全一致（比全集） */
  readonly shared: readonly string[] | null;
  /** 实际参与比对的用例名（`shared ?? 全部基线用例`）—— 为空的语义是「无从比较」 */
  readonly compared: readonly string[];
}

export function compareFacts(baseline: EvalReport, candidate: EvalReport): Comparison {
  const base = new Map(baseline.cases.map((c) => [c.name, c]));
  const cand = new Map(candidate.cases.map((c) => [c.name, c]));

  const regressedCases = [...base.values()]
    .filter((b) => isRegression(b, cand.get(b.name)))
    .map((b) => b.name)
    .sort();
  // 「修好了」必须是**候选侧跑成的那些全部过**，不是「过半算过」。
  //
  // 差别在 `--repeat 3` 上是一个可复现的假阳性：`passed` 的判据是
  // `passedSamples * 2 >= samples`（`sample.ts`），于是 0/3 → 2/3 也算 `passed: true`
  // —— 若真实成功率 p=0.5，观测到 ≥2/3 的概率是 50%。把这个当「修好」写进账本，
  // 等于把一次抛硬币记成一次修复。而 `regressedCases` 那一侧早就有对应的严格判据
  // （`collapsed`：候选里一次都没过），两侧的严格程度必须对称，否则门会同时
  // 「因为一次没过就判退步」和「因为过了两次就判修好」。
  const fixedCases = [...base.values()]
    .filter((b) => !passedValid(b) && solidlyFixed(cand.get(b.name)))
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

  const common: CommonFacts = {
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
  };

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

  return {
    common,
    setIssue,
    setDiff,
    baseRate,
    candRate,
    scopeNote,
    rateUnit,
    baseCost,
    candCost,
    passRateDelta,
    tokenDelta,
    costDelta,
    base,
    cand,
    shared,
    compared,
  };
}

/**
 * 候选侧是不是**稳稳地**过了这条用例。
 *
 * 三条口径，都只在有采样数时才收紧：
 * - 没有 `samples`（老报告 / 手写夹具）⇒ 只能信 `passed`，行为不变；
 * - 有 `samples` ⇒ 要求**跑成的每一次都过**，一次都不能挂。
 *
 * 分母是 `validSamplesOf` 而不是 `samples`：崩掉的采样没有交出结果，它既不是「过了」
 * 也不是「挂了」。按总采样数要求全过，等于「一次端点超时」就能否定一条真修好了的
 * 改动 —— 与 `gate` 里 `collapsed`（候选侧 0/N）互为镜像：那边也只看跑成的那些。
 *
 * 两条都用同一个数 `MIN_SIGNIFICANCE_SAMPLES` 作下限的道理在于：采样数不足 3 时，
 * 2/2 与 0/2 都撑不起任何一个方向的结论。
 */
function solidlyFixed(c: CaseResult | undefined): boolean {
  if (c === undefined || !c.passed) return false;
  if (c.samples === undefined) return true;
  const valid = validSamplesOf(c);
  if (valid === undefined || valid === 0) return false;
  const passedCount = c.passedSamples ?? (c.passed ? 1 : 0);
  return passedCount >= valid;
}

/**
 * 「基线过、候选挂」的一条 —— 两侧都用 `passedValid`（按跑成的采样判）。
 *
 * 直接读 `c.passed` 的代价是一次端点故障：3 次采样里 1 过 2 崩 ⇒ `passed: false`
 * ⇒ 候选被判成「把这条改坏了」。而**候选侧一次都没跑成**的更不该算回归：那是没有
 * 读数，不是退步。`gate` 见到这种用例会直接判「无从比较」，这里先把名单清干净，
 * 免得那份拒绝结论自己带着一条假回归。
 */
function isRegression(b: CaseResult, c: CaseResult | undefined): boolean {
  if (c === undefined || !passedValid(b) || passedValid(c)) return false;
  return !unmeasuredOf(c);
}

/** 用例级通过率差 —— 只在拿不到采样数（老报告 / 单次采样）时用 */ function caseRateDelta(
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
export function ratioDelta(baseValue: number, candValue: number): number {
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
