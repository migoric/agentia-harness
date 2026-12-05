import { validSamplesOf } from '../run/broken.js';
import type { EvalReport } from '../types.js';

/**
 * 样本级视图 —— 把「两边各跑了 n 次」变成同一把尺子。
 *
 * 存在的理由是一个**口径分裂**：报告的 `passRate` 是样本级微平均（Σ passedSamples /
 * Σ samples），而门里的硬否决按 `passed`（过半）判。两把尺子各用一处时没人看得出来，
 * 直到开了 `--repeat`：
 *
 * - 3/3 → 1/3：布尔翻了 ⇒ `regressedCases` 抓到（这条一直是对的）；
 * - 3/3 → 2/3：布尔没翻、汇总只掉 2pt ⇒ **哪里都不出现**，报告读起来像什么都没发生。
 *
 * 后者不该否决（n=3 分不出 100% 与 67%），但也不该消失：下一轮该先看哪几条在松，
 * 是归因要回答的问题。所以这里只负责**读出来**，判定权仍在 `gate.ts`。
 */

export interface SampleCounts {
  readonly passed: number;
  readonly total: number;
}

export interface SampleView {
  readonly base: SampleCounts;
  readonly cand: SampleCounts;
  /** 样本级通过率差（候选 − 基线） */
  readonly delta: number;
  /** 样本级下滑、但布尔没翻的用例名（布尔翻了的已进 `regressedCases`，不重复计） */
  readonly dropped: readonly string[];
}

/**
 * 算样本级视图；**任何一条**被比对的用例在某一侧缺 `samples` / 两侧采样数不同
 * ⇒ 返回 `undefined`（「不知道」而不是「没有变化」）。
 *
 * 为什么要求两侧**逐条**采样数相同：不同就是实验设计不一致（候选跑 5 次、基线跑 3 次），
 * 此时总量差里混着「多跑了几次」—— 那正是 `significance` 拒绝计算的理由，这里也
 * 不该给出一个看起来精确的数。
 *
 * 「采样数相同」比的是**发起了几次**（`samples`），分母用的是**跑成了几次**
 * （`validSamplesOf`）。两者必须分开：崩掉的那次采样没有交出结果，把它计入分母
 * 等于让一次端点超时变成候选侧的 −33pt。排除之后两边分母可以不同 —— 那不是设计
 * 变了，是运气不同，而 `significance` 的 Fisher 检验本来就允许两边总数不等。
 */
export function sampleView(
  baseline: EvalReport,
  candidate: EvalReport,
  names: readonly string[],
  flipped: readonly string[],
): SampleView | undefined {
  if (names.length === 0) return undefined;
  const base = new Map(baseline.cases.map((c) => [c.name, c]));
  const cand = new Map(candidate.cases.map((c) => [c.name, c]));
  let bp = 0;
  let bt = 0;
  let cp = 0;
  let ct = 0;
  const dropped: string[] = [];
  const skip = new Set(flipped);
  for (const n of names) {
    const b = base.get(n);
    const c = cand.get(n);
    if (b === undefined || c === undefined) return undefined;
    const bs = b.samples;
    const cs = c.samples;
    if (bs === undefined || cs === undefined || bs !== cs || bs === 0) return undefined;
    const bValid = validSamplesOf(b);
    const cValid = validSamplesOf(c);
    // 一侧一次都没跑成 ⇒ 这条用例没有读数。整条视图退回「不知道」，由门去说清楚
    // （按 0 计入分母会把「没测到」算成「没通过」，方向恰好是错的）
    if (bValid === undefined || cValid === undefined || bValid === 0 || cValid === 0) {
      return undefined;
    }
    const bPass = Math.min(b.passedSamples ?? (b.passed ? 1 : 0), bValid);
    const cPass = Math.min(c.passedSamples ?? (c.passed ? 1 : 0), cValid);
    bp += bPass;
    bt += bValid;
    cp += cPass;
    ct += cValid;
    if (!skip.has(n) && cPass < bPass) dropped.push(n);
  }
  if (bt === 0 || ct === 0) return undefined;
  return {
    base: { passed: bp, total: bt },
    cand: { passed: cp, total: ct },
    delta: cp / ct - bp / bt,
    dropped: dropped.sort(),
  };
}
