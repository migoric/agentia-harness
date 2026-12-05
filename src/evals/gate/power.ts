import { validSamplesOf } from '../run/broken.js';
import type { EvalReport } from '../types.js';

/**
 * 「这份设计看得见多大的位移」—— 统计**分辨率**（与 `significance()` 的 p 值成对）。
 *
 * 为什么它是独立一块而不是 p 值旁边的一行算式：一个「不显著」的判决**自带两种读法**
 * ——「没有退步」与「这次看不见」。此前全仓只有前一种读法，于是
 *
 * ```
 * 3 条用例 × 3 次采样，p=0.62，判 pass
 * ```
 *
 * 被读成「确认没退步」，而同一份设计的最小可检出位移是 **42pt**：任何小于 42pt 的
 * 退步在这份数据里**没有被观测到**，不是「不显著」。这个区别决定了下一轮该干什么：
 * 前者去改提示词，后者去加用例。
 *
 * 所以本模块只做一件事：把「这份数据能分辨什么」算成一个数，让每条「没有退步」的
 * 结论都能自己说清它的适用范围。判据（谁该被否决）仍在 `gate.ts`。
 *
 * 用的公式是配对设计的标准误：
 *
 * ```
 * se(Δ) ≈ sqrt(2·p̄(1−p̄) / n)        n = 每边样本数
 * mdd   = (z_{1−α} + z_{1−β}) · se   α=0.05 单侧、power=0.8
 * ```
 *
 * 它同时说明了一件评审里反复出现的事：**N（用例数）与 R（采样数）在精度上完全对称**。
 * `--repeat 3` 与「多写 3 条用例」买到同样的 se，但只有后者扩大覆盖 —— 泛化靠 N，
 * 不靠 R。这就是为什么结论后面挂的是「N 条 × R 次」而不是一个光秃秃的 pt 数。
 */

/** `z_{0.95} + z_{0.80}`：单侧 α=0.05、power=0.8 的两个分位之和 */
export const POWER_FACTOR = 2.4865;

/**
 * 低于这个分辨率就不再往结论后面挂附注。
 *
 * 10pt 是判定「这条提示词改得好不好」够用的精度（一条用例翻转通常就是 20~30pt）。
 * 设计已经细到这个量级时，再补一句「只能看见 8pt」只会稀释真正要读的那句话。
 */
export const REPORTABLE_MDD = 0.1;

export interface SampleTotals {
  readonly passed: number;
  readonly total: number;
  readonly cases: number;
}

/**
 * 一份报告在**指定用例**上的样本级合计；缺 `samples`（没开重复采样 / 老报告）时
 * 返回 `undefined` —— 那时连方差都估不出来，任何分辨率都是编的。
 *
 * `shared` 为 null 时统计全量。被点名的用例缺 `samples` 也算不知道：交集里混进一条
 * 没采样的用例，两个总数就不再是同一把尺子。
 *
 * **分母是「真跑成的采样」**，不是「发起过的采样」：`stopReason ∈ {error, threw,
 * timeout}` 的那几次没有交出任何结果，把它们算进分母等于把「端点挂了」记成
 * 「模型答错了」—— 这里的每一个数最后都进 p 值与 mdd，而那两样是判据的依据。
 * 崩掉的次数不丢：`brokenSamplesOf` 读得到，门的附注会把它们报出来。
 */
export function sampleTotals(
  r: EvalReport,
  shared: readonly string[] | null = null,
): SampleTotals | undefined {
  if (r.samples === undefined) return undefined;
  const names = shared === null ? null : new Set(shared);
  let passed = 0;
  let total = 0;
  let cases = 0;
  for (const c of r.cases) {
    if (names !== null && !names.has(c.name)) continue;
    if (c.samples === undefined) return undefined;
    const valid = validSamplesOf(c);
    // `validSamplesOf` 在有 `samples` 时一定给数（上面已经拦掉缺席的那种）
    if (valid === undefined) return undefined;
    cases++;
    total += valid;
    // 崩掉的那几次不可能判过。真出现「passedSamples > 有效数」（手改报告 / 坏数据），
    // 夹到有效数上 —— 让通过率超过 1 比让这个数偏低更难查
    passed += Math.min(c.passedSamples ?? (c.passed ? 1 : 0), valid);
  }
  if (names !== null && cases !== names.size) return undefined;
  return total > 0 ? { passed, total, cases } : undefined;
}

/**
 * 比例的点估计 —— 加 0.5 次伪计数（Jeffreys 的先验均值）。
 *
 * 不加的后果是**在两端退化**：9/9 全过时 p(1−p)=0，算出「9 次采样能分辨任何位移」，
 * 而那与事实相反（9 次全过对 p=0.9 的检出率只有 0.39）。半次伪计数把两头拉回来，
 * 方向是**保守**（分辨率算得比真实略差），与门「宁可错拒」的取舍一致。
 */
function smoothed(passed: number, total: number): number {
  return total === 0 ? 0.5 : (passed + 0.5) / (total + 1);
}

/** 最小可检出位移（比例分量；0.42 = 42pt）。`perSide` 缺省取 `total` */
export function minDetectable(passed: number, total: number, perSide = total): number {
  const p = smoothed(passed, total);
  return POWER_FACTOR * Math.sqrt((2 * p * (1 - p)) / Math.max(1, perSide));
}

/**
 * 要看见 `delta` 这么大的位移，需要**多少条用例** —— 按同一份设计的每-case 采样数
 * 折算（`mdd ∝ 1/√N`，所以 `N' = N·(mdd/δ)²`）。
 *
 * 这是「不显著 ⇒ 加 --repeat」那句话的替代品。它回答的是**设计问题**（要多少条
 * 用例）而不是调参问题（采几次），因为只有 N 扩大覆盖。
 */
export function casesFor(
  delta: number,
  d: { readonly mdd: number; readonly cases: number },
): number {
  if (delta <= 0) return Number.POSITIVE_INFINITY;
  return Math.max(d.cases, Math.ceil(d.cases * (d.mdd / delta) ** 2));
}

export interface Detection {
  /** 最小可检出位移（比例分量） */
  readonly mdd: number;
  /** 每边样本数（两边不一致时取大的，分辨率因此是**乐观**的那个；见 `detectionOf`） */
  readonly perSide: number;
  readonly cases: number;
  /** 每条的采样数；各条不一致时取平均 —— 附注里写的是「N 条 × R 次」的近似 */
  readonly perCase: number;
}

/**
 * 两份报告的分辨率。
 *
 * `perSide` 取**两边较大的那个样本数**：分辨率是「这份设计最好能到什么程度」的陈述，
 * 取大的那一边等于给出乐观值。取小的会把「候选早停只跑了 2 条」说成设计本身的分辨率，
 * 而那是一次提前收工的后果，已在 `decidedNoteOf` 里单独说了。
 */
export function detectionOf(
  baseline: EvalReport,
  candidate: EvalReport,
  shared: readonly string[] | null = null,
): Detection | undefined {
  const b = sampleTotals(baseline, shared);
  const c = sampleTotals(candidate, shared);
  if (b === undefined || c === undefined || b.cases === 0) return undefined;
  const perSide = Math.max(b.total, c.total);
  return {
    mdd: minDetectable(b.passed + c.passed, b.total + c.total, perSide),
    perSide,
    cases: b.cases,
    perCase: Math.max(1, Math.round(b.total / b.cases)),
  };
}

/** 「3 条用例 × 3 次采样」—— 附注里那个分母的写法，两处共用一份措辞 */
export function designOf(d: Detection): string {
  return `${d.cases} 条用例 × ${d.perCase} 次采样`;
}

/** 比例 → 「42.0pt」 */
export function pt(x: number): string {
  return `${(x * 100).toFixed(1)}pt`;
}
