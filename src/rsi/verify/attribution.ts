import type { AssetSet } from '../../assets/types.js';
import { findAsset } from '../../assets/types.js';
import type { EvalReport } from '../../evals/types.js';
import { collectFailures } from '../detect/attribute.js';
import { blamesOf } from '../detect/blame.js';

/**
 * 可归因率 —— 「这条失败，能不能指出是哪一句资产正文说反了」。
 *
 * ## 为什么它值得一个判据
 *
 * 5.2 节的验证层级说的是「信号强度」，这里说的是**信号的可用性**：一条失败的
 * 归因给不出来，下一轮就只能按 `omission` 的硬规则把主 agent 提到第一 —— 而那
 * 正是 2026-12-06 `rsi-triage` 上白烧一轮的来历（第一提案改 `agent:main`，
 * BLOCK，+0.0pt，靠 alternate 才摸回 `agent:triage`）。
 *
 * 有一类改动**只**做这件事：它一条用例都不用修好，但它让本来定位不到的失败
 * 变成能定位到（把冲突写成相邻两句、把口径显式写在一行里、把否决句挪到它该
 * 否的那条规则旁边）。这类改动在旧的采纳判据下永远被拒 —— 因为四条收益全都要
 * 「这一轮就兑现」。于是这类最该先做的事，反而永远排在后面。
 *
 * ## 判据（机械、可复核、刻意窄）
 *
 * 只在**两次都失败**的同一条用例上比：
 *
 * 1. 由「归因给不出目标」变成「给得出」的条数 > 0（`gained`）；
 * 2. 反向一条都没有（`lost`）—— 把一条本来能定位的失败弄成定位不到，不算收益；
 * 3. 新认出来的病根**必须指在候选正文里原本就存在的那一行**（`quote` 在基线正文里）；
 * 4. 数值型病根（`quote` 为空）不算 —— 它没有原文可比，无法排除「补丁自己写了
 *    那个数字，于是归因指着它」。
 *
 * 第 3、4 条是同一个洞的两半：`blame.ts` 的判据是「某一行写了实际发生过的值，
 * 且那一行里没有期望值」。一段**新加**的正文若把旧错口径复述一遍（「过去按 P3
 * 处理」），归因就会指着新加的这句 —— 覆盖率涨了，病根却一个字没动。要求引用
 * 行在基线正文里，就把「认出了旧的错」与「自己写了一句新的错」分开。
 *
 * 剩下的风险如实写在这里：一段既复述旧错、又加解释的补丁，仍可能因为旧行存在而
 * 被认成「认出病根」。这个洞由下一轮的 gate 兜着 —— 它换来的是「归因可定位」，
 * 不是「用例变好」，所以下一轮真要修的时候仍然要过同一道门。
 */
export interface AttributionGain {
  /** 这条改动该不该按「可诊断性」采纳 */
  readonly ok: boolean;
  /** 一句话（进 journal / 轮次记录）：涨了多少、哪些用例由不可归因变可归因 */
  readonly reason: string;
  /** 两次都失败的用例数（分母） */
  readonly failing: number;
  readonly before: number;
  readonly after: number;
  readonly gained: readonly string[];
  readonly lost: readonly string[];
}

/**
 * 两次都失败、且归因能不能定位 —— 按用例名比。
 *
 * 分母是**交集**：候选修好的那条不进分母（它已经是收益，走 `fixedCases` 那条路），
 * 候选新失败的那条也不进（那是回归，gate 已经拦了）。
 */
export function attributionGain(opts: {
  readonly baseline: EvalReport;
  readonly baselineAssets: AssetSet;
  readonly candidate: EvalReport;
  readonly candidateAssets: AssetSet;
}): AttributionGain {
  const failing = opts.baseline.cases
    .filter((c) => !c.passed)
    .map((c) => c.name)
    .filter((n) => opts.candidate.cases.some((c) => c.name === n && !c.passed));
  const before = attributedOf(failing, opts.baseline, opts.baselineAssets, undefined);
  // 候选侧要求引用行在**基线正文**里：新加的句子不算「认出了病根」，见文件头第 3 条
  const after = attributedOf(failing, opts.candidate, opts.candidateAssets, opts.baselineAssets);
  const gained = failing.filter((n) => !before.has(n) && after.has(n));
  const lost = failing.filter((n) => before.has(n) && !after.has(n));
  const ok = gained.length > 0 && lost.length === 0;
  return {
    ok,
    reason: ok
      ? `可归因率 ${before.size}/${failing.length} → ${after.size}/${failing.length}` +
        `（${gained.join('、')} 由「定位不到病根」变成「定位到」）` +
        ' —— 这不是修好，是让下一轮能修'
      : lost.length > 0
        ? `可归因率 ${before.size}/${failing.length} → ${after.size}/${failing.length}` +
          `，且有 ${lost.length} 条由「能定位」变成「定位不到」（${lost.join('、')}）—— 不算收益`
        : `可归因率 ${before.size}/${failing.length} → ${after.size}/${failing.length}` +
          '，没有一条失败由「定位不到」变成「定位到」',
    failing: failing.length,
    before: before.size,
    after: after.size,
    gained,
    lost,
  };
}

/**
 * 这批用例里，哪些能被归因指出目标。
 *
 * `prior` 给了就要求引用行出现在**它的**正文里（候选侧用基线资产当 prior）。
 * 数值型病根一律不算：它没有可比对的原文。
 */
function attributedOf(
  failing: readonly string[],
  report: EvalReport,
  assets: AssetSet,
  prior: AssetSet | undefined,
): ReadonlySet<string> {
  const wanted = new Set(failing);
  const blames = blamesOf(collectFailures(report), assets).filter(
    (b) => b.quote !== '' && (prior === undefined || quoteIn(prior, b.target, b.quote)),
  );
  const out = new Set<string>();
  for (const b of blames) {
    for (const c of b.cases) if (wanted.has(c)) out.add(c);
  }
  return out;
}

/** 这一行原文还在不在那份资产的正文里（`prior` 用基线资产，见 `attributedOf`） */
function quoteIn(assets: AssetSet, target: string, quote: string): boolean {
  const asset = findAsset(assets, target);
  return asset?.body.includes(quote) === true;
}
