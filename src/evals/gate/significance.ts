import type { EvalReport } from '../types.js';

/**
 * 「这次变化是真的吗」—— 唯一一处给门的判定加统计前提的地方。
 *
 * 单拆一个模块的理由不是行数：它是**纯函数 + 纯统计**，与「谁该被否决」是两件事。
 * 混在 `gate.ts` 里时它只能经由门被间接测到（要造两份完整报告才验证得到一个 p 值），
 * 而那正是最容易写错、又最难发现的一块。
 */

/**
 * 判「显著」的采样下限。
 *
 * 2 次采样能算出一个 p 值，但那个数撑不起「不显著 ⇒ 没问题」的结论：一条用例只有
 * 两个观测时，3 次里掉 1 次就让汇总掉 33pt，而任何检验在这个尺度上都只能给出
 * 「什么也证明不了」—— 二项分布在 n=2 上最多只有 3 个取值，最小的单侧 p 也有 0.25。
 * 于是 n=2 的实际效果是**更容易把真退步判成噪声**，方向与门「宁可错拒、不可放过」
 * 的取舍相反。
 *
 * 3 是能同时做两件事的下限：一条用例内部出现「部分失败」（3 次里 1 次挂）时，
 * 汇总里至少有 33% 的位移，检验才有机会过临界值。要更稳就继续加，这个数只保证
 * 「不算白跑」。
 */
export const MIN_SIGNIFICANCE_SAMPLES = 3;

/** 单侧检验的显著性水平 —— 与「一个方向上的 5%」这个行业惯例同一个数 */
export const ALPHA = 0.05;

export interface SignificanceResult {
  /** 通过率**下降**显著（门的否决方向） */
  readonly significant: boolean;
  /** 通过率**上升**显著（采纳判据的收益方向） */
  readonly improved: boolean;
  /** 采样数低于判显著的下限 —— 两个布尔都不可信 */
  readonly underpowered: boolean;
  readonly minSamples: number;
  /**
   * 观察方向上的**单侧精确 p 值**（Fisher 精确检验）。
   *
   * 为什么不用 z：两比例 z 检验用**合并比例**估标准误，而合并比例在 p→0 或 p→1 时
   * 方差估计会失效，方向还是错的那一边。一个可复现的例子（2026-12-03 的
   * `rsi-warehouse` 真机读数）：0/3 → 2/3，z=1.73 判「显著」，而精确单侧 p=0.20。
   * 两种口径差 4 倍，而门拿它当否决权的依据。
   *
   * 精确检验的代价是算力（O(样本数) 而不是 O(1)），但这里 N 是采样总数（几十到几百），
   * 一次比较几微秒 —— 用一个可能给出错误符号的近似值换这点算力，不划算。
   */
  readonly p: number;
  /**
   * 合并比例下的 z 值 —— **只作参照**，不参与任何判定。
   *
   * 留着它的理由是可复核：历史读数、老日志、别人算过的数都是 z，突然只剩 p 会让
   * 「同一份数据两次结论不同」无从对账。但 `significant` / `improved` 绝不读它。
   */
  readonly z: number;
  readonly samples: number;
  readonly baseRate: string;
  readonly candRate: string;
}

/**
 * 通过率变了**是否显著** —— 两比例的单侧 Fisher 精确检验（α=0.05）。
 *
 * 为什么需要这一步：没有它，`--repeat` 白跑。一次 3 采样的 3/3 → 2/3 会被读成
 * 「下降 33pt」而硬否决，而它完全可能是同一分布的两次抽样。
 *
 * 四个刻意的边界：
 *
 * 1. **两边采样数必须相同且 ≥ 2**，否则返回 `undefined`（退回按点估计判）。
 *    采样数不同意味着两边调优不一致 —— 那不是统计问题，是实验设计问题，
 *    拿它算 p 值只会给一个「看起来严谨」的错数。
 * 2. **只统计被比对的用例**。`shared` 给定时就是交集 —— 能走到这一步说明调用方
 *    显式放行了集合差异（`allowCaseSetChange`），此时按交集做检验是唯一有意义的口径。
 * 3. **方向由 `diff` 的符号定**，不由调用方定：同一个函数既服务「下降是否显著」，
 *    也服务「上升是否显著」。两个方向各算各的尾概率，所以 `significant` 与 `improved`
 *    不可能同时为真 —— 除非 diff 为 0，此时两者都假、`p = 1`。
 * 4. **采样数 < `MIN_SIGNIFICANCE_SAMPLES` 时如实标 `underpowered`**，两个布尔都给
 *    false，不给「不显著」这个结论 —— 见那个常量的注释。调用方必须读 `underpowered`
 *    才知道自己拿到的是「没差异」还是「测不出来」。
 */
export function significance(
  baseline: EvalReport,
  candidate: EvalReport,
  shared: readonly string[] | null = null,
): SignificanceResult | undefined {
  const bs = baseline.samples;
  const cs = candidate.samples;
  if (bs === undefined || cs === undefined || bs < 2 || bs !== cs) return undefined;

  const b = countSamples(baseline, shared);
  const c = countSamples(candidate, shared);
  if (b === undefined || c === undefined) return undefined;

  const diff = c.passed / c.total - b.passed / b.total;
  // 合并比例只用来算那个「参照用」的 z，不再参与判定
  const pool = (b.passed + c.passed) / (b.total + c.total);
  const se = Math.sqrt(pool * (1 - pool) * (1 / b.total + 1 / c.total));
  const z = se === 0 ? (diff < 0 ? Number.NEGATIVE_INFINITY : 0) : diff / se;
  const p =
    diff === 0
      ? 1
      : fisherTail(c.passed, c.total, b.passed, b.total, diff > 0 ? 'greater' : 'less');
  const underpowered = bs < MIN_SIGNIFICANCE_SAMPLES;

  return {
    // 判据是 `p ≤ α` 而不是 `p < α`：精确检验是**离散**的，n=3 时最极端的表
    // （3/3 vs 0/3）p 恰好等于 0.05。用严格小于，这个样本量上就永远没有任何表
    // 能被判显著 —— `MIN_SIGNIFICANCE_SAMPLES = 3` 会变成一句自我否定的注释。
    significant: !underpowered && diff < 0 && p <= ALPHA,
    improved: !underpowered && diff > 0 && p <= ALPHA,
    underpowered,
    minSamples: MIN_SIGNIFICANCE_SAMPLES,
    p,
    z,
    samples: bs,
    baseRate: `${b.passed}/${b.total}`,
    candRate: `${c.passed}/${c.total}`,
  };
}

/**
 * 2×2 表的单侧 Fisher 精确检验。
 *
 * 表是「候选 × 基线」两行、过/挂两列：
 *
 * ```
 *            过        挂
 * 候选    cP    cTotal-cP
 * 基线    bP    bTotal-bP
 * ```
 *
 * 在「两边同分布」的零假设下，候选通过的条数服从**超几何分布**（边际固定）：
 * `P(X=k) ∝ C(K,k)·C(N-K,n-k)`，其中 K 是要么过、要么挂的**总通过数**、n 是候选的
 * 样本数。`greater` 取 `P(X ≥ cP)`，`less` 取 `P(X ≤ cP)`。
 *
 * 不直接算组合数，也不建对数阶乘表，而是**从下界往上递推权重**：
 * `w(k)/w(k-1) = (K-k+1)(n-k+1) / (k·(N-K-n+k))`。三个好处：
 * - 没有阶乘，几十万倍的范围里都不溢出（`C(200,100)` 已经超过 double 的整数精度，
 *   而 `lgamma` 在 n 很小时反而不准）；
 * - 每一项都只是相邻两项的比，数值上是 O(1) 的乘除，不必用 log-sum-exp 去救下溢；
 * - 权重最后统一除以总和，所以起点的绝对值不重要 —— 从 `w(lo)=1` 开始即可。
 */
function fisherTail(
  candPassed: number,
  candTotal: number,
  basePassed: number,
  baseTotal: number,
  dir: 'greater' | 'less',
): number {
  const n = candTotal;
  const N = candTotal + baseTotal;
  const K = candPassed + basePassed;
  if (n === 0 || N === 0) return 1;
  // 候选通过条数的合法取值范围（受两个边际同时约束）
  const lo = Math.max(0, n - (N - K));
  const hi = Math.min(K, n);
  if (lo > hi) return 0;
  const tailSide = (k: number): boolean => (dir === 'greater' ? k >= candPassed : k <= candPassed);
  let w = 1;
  let total = 0;
  let tail = 0;
  for (let k = lo; k <= hi; k++) {
    if (k > lo) {
      w *= ((K - k + 1) * (n - k + 1)) / (k * (N - K - n + k));
      // 极端参数（上万次采样）下权重的绝对值会顶到 double 上限：整体等比缩小即可，
      // 我们要的是 tail/total 这个比值，绝对值无所谓
      if (w > 1e150) {
        w /= 1e150;
        total /= 1e150;
        tail /= 1e150;
      }
    }
    total += w;
    if (tailSide(k)) tail += w;
  }
  return total === 0 ? 0 : Math.min(1, tail / total);
}

/**
 * 一份报告在**指定用例**上的样本级统计；缺少 `samples`（老报告）时返回 undefined。
 *
 * `shared` 为 null 时统计全量。被点名的用例缺 `samples` 也算不知道 —— 交集里混进
 * 一条没采样的用例，两个总数就不再是同一把尺子。
 */
function countSamples(
  r: EvalReport,
  shared: readonly string[] | null,
): { readonly passed: number; readonly total: number } | undefined {
  if (r.samples === undefined) return undefined;
  const names = shared === null ? null : new Set(shared);
  let passed = 0;
  let total = 0;
  let seen = 0;
  for (const c of r.cases) {
    if (names !== null && !names.has(c.name)) continue;
    if (c.samples === undefined) return undefined;
    seen++;
    total += c.samples;
    passed += c.passedSamples ?? (c.passed ? 1 : 0);
  }
  if (names !== null && seen !== names.size) return undefined;
  return total > 0 ? { passed, total } : undefined;
}
