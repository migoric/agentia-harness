import type { EvalReport } from '../types.js';
import { pairedTest } from './paired.js';
import { minDetectable, sampleTotals } from './power.js';

/**
 * 「这次变化是真的吗」—— 唯一一处给门的判定加统计前提的地方。
 *
 * 单拆一个模块的理由不是行数：它是**纯函数 + 纯统计**，与「谁该被否决」是两件事。
 * 混在 `gate.ts` 里时它只能经由门被间接测到（要造两份完整报告才验证得到一个 p 值），
 * 而那正是最容易写错、又最难发现的一块。
 */

/**
 * 判「显著」的采样下限 —— **只回答「这个 p 值算不算数」，不回答「这份数据看得见什么」**。
 *
 * 2 次采样能算出一个 p 值，但那个数撑不起「不显著 ⇒ 没问题」的结论：一条用例只有
 * 两个观测时，3 次里掉 1 次就让汇总掉 33pt，而二项分布在 n=2 上最多 3 个取值，
 * 最小的单侧 p 也有 0.25。于是 n=2 的实际效果是**更容易把真退步判成噪声**，
 * 方向与门「宁可错拒、不可放过」的取舍相反。
 *
 * 但 3 这个数**不保证精度**，此前这段注释写的「3 是能同时做两件事的下限」是错的
 * （2026-12-03 的评审 §1.4 把功效算了一遍）：3 条用例 × 3 次采样、p≈0.85 时，
 * 单侧 α=0.05、power=0.8 下的最小可检出位移是 **41.8pt** —— 那是「一条用例整条崩」
 * 的量级，不是「轻微过拟合」。真正的分辨率由 `power.ts` 现算，随结论一起输出；
 * 这个常量只拦「连 p 值都不该被引用」的情形。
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
   * 观察方向上的**边际单侧精确 p 值**（Fisher 精确检验，两边的总通过数）。
   *
   * 这是 2026-12-03 版引入的那把尺子，保留原值供对账；**判定不再只看它** ——
   * `basis === 'paired'` 时 `decisionP` 来自配对符号翻转检验（见 `paired.ts`）。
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
  /**
   * 参与比对的**用例条数**。
   *
   * 与 `samples` 并列而不是只给一个：`p` 回答的是「通过率这个边际量变了没」，
   * 而`样本数 / 用例数`才是「每条用例被采了几次」。读结论的人要能一眼看出
   * 「9 个样本」到底是 9 条用例各跑 1 次，还是 3 条各跑 3 次 —— 前者是覆盖，
   * 后者是精度，而两者的可信范围差得很远。
   */
  readonly cases: number;
  /** 每条的采样数（各条不一致时是平均值） */
  readonly perCase: number;
  /**
   * 这份设计的**最小可检出位移**（比例分量）。见 `power.ts`。
   *
   * 它与 `p` 必须成对出现：只给 p，「不显著」就会被读成「没退步」；给出 mdd，
   * 同一句话变成「小于 mdd 的差异这次没有被观测到」—— 那才是数据支持的那句话。
   */
  readonly mdd: number;
  readonly baseRate: string;
  readonly candRate: string;
  /**
   * 配对检验（以用例为配对单元）：`p` 为单侧符号翻转检验 p 值。
   *
   * 缺席 = 可用配对数不足 2（单条用例无法配对）或逐样本结构不完整 —— 此时判定
   * 退回边际检验（`basis: 'marginal'`）。
   */
  readonly paired:
    | {
        readonly p: number;
        readonly cases: number;
        readonly down: number;
        readonly up: number;
        readonly method: 'exact' | 'monte-carlo';
      }
    | undefined;
  /** 判定实际采用哪个检验：配对优先，不足 2 对时退回边际 */
  readonly basis: 'paired' | 'marginal';
  /** 判定实际用的 p 值（`paired.p` 或 `p`）—— `significant`/`improved` 只看它 */
  readonly decisionP: number;
}

/**
 * 多重比较校正：同一道门连看 `looks` 次时每次的门槛（Bonferroni：族水平 α / 次数）。
 *
 * `rsi --rounds N` 的每一轮都是对同一套资产的一次独立门判定。固定 α=0.05 连看 5 轮，
 * 「至少出现一次假显著」的概率约 23% —— 校正后每轮门槛 0.05/5=0.01，族水平才回到 5% 内。
 */
export function alphaForLooks(alpha: number, looks: number): number {
  return alpha / Math.max(1, looks);
}

/**
 * 跨进程序贯看的单次门槛 —— 第 k 次看用 `α / (k(k+1))`，累计支出 `α·k/(k+1) < α`。
 *
 * 与 `alphaForLooks` 的分工：那个用于**已知计划轮数**（`--rounds N`，Bonferroni 分摊）；
 * 这个用于**不知道会看多少次**的常驻 worker（`--watch` 重启后还接着算）：每次看的
 * 增量支出 `α/(k(k+1))` 级数求和恰好收敛到 α，任何时刻累计族错误率都不超过 α。
 * 代价是比 `α/k` 更严（第 2 次看 0.0083 而非 0.0167）—— 放宽不是这里该做的事。
 */
export function alphaForSequentialLook(alpha: number, look: number): number {
  const k = Math.max(1, Math.floor(look));
  return alpha / (k * (k + 1));
}

/** 看过 k 次之后累计花掉的 α（可当 `--json` 对账用） */
export function sequentialAlphaSpent(alpha: number, look: number): number {
  const k = Math.max(0, Math.floor(look));
  return alpha * (k / (k + 1));
}

/**
 * 结论里给检验起名的那几个字（gate 与 worth 两处共用一份措辞）。
 *
 * 配对检验精确枚举时说「配对精确检验」，Monte Carlo 时说「配对置换检验」；
 * 退回边际时说「单侧精确检验」—— 读结论的人要能分清这个 p 是谁算的。
 */
export function significanceLabel(sig: SignificanceResult): string {
  if (sig.basis === 'marginal') return '单侧精确检验';
  return sig.paired?.method === 'exact' ? '配对精确检验' : '配对置换检验';
}

/**
 * 通过率变了**是否显著** —— 配对符号翻转检验优先，单条用例时退回两比例单侧
 * Fisher 精确检验（α=0.05）。
 *
 * 判定口径（2026-12-16 升级）：`decisionP` 是 `paired.p`（至少 2 对可用时）或
 * 边际 Fisher `p`；`significant`/`improved` 只看 `decisionP`。`p` 仍保留 Fisher
 * 的原值供对账，但不再单独决定结论。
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
 *
 * 口径的**适用范围**必须一起说（2026-12-03 评审 §1.3 的结论）：`p` 是按**采样次数**
 * 算的，它检验的是「通过率这个边际量变了没」，不是「有几条用例真的变差了」。9 个样本
 * 来自 3 条用例时，这三条不是 9 次独立观测 —— 它们共享同一份资产与同一段提示词，
 * 只是采样温度不同。所以 p 小只说明**边际量**动了，泛化要靠布尔翻转（`regressedCases`）
 * 与留出集。同一条理由也解释了为什么「加用例」比「加采样」值：两者对 se 的贡献相同，
 * 只有前者扩大覆盖。分辨率由 `mdd` 随结论一起给出。
 */
export function significance(
  baseline: EvalReport,
  candidate: EvalReport,
  shared: readonly string[] | null = null,
  alpha: number = ALPHA,
): SignificanceResult | undefined {
  const bs = baseline.samples;
  const cs = candidate.samples;
  if (bs === undefined || cs === undefined || bs < 2 || bs !== cs) return undefined;

  const b = sampleTotals(baseline, shared);
  const c = sampleTotals(candidate, shared);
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
  // 配对优先：把「同一条用例」作为配对单元，能多看出「每条都掉一点」的退步，
  // 也不把「一条硬用例抖了」错算成整体变化。至少 2 对才算得动（1 对 p 恒 0.5）。
  const sharedNames = shared ?? baseline.cases.map((x) => x.name);
  const paired = pairedTest(baseline, candidate, sharedNames);
  const basis: 'paired' | 'marginal' = paired !== undefined ? 'paired' : 'marginal';
  const decisionP = paired !== undefined ? paired.p : p;
  const underpowered = bs < MIN_SIGNIFICANCE_SAMPLES;

  return {
    // 判据是 `p ≤ α` 而不是 `p < α`：精确检验是**离散**的，n=3 时最极端的表
    // （3/3 vs 0/3）p 恰好等于 0.05。用严格小于，这个样本量上就永远没有任何表
    // 能被判显著 —— `MIN_SIGNIFICANCE_SAMPLES = 3` 会变成一句自我否定的注释。
    significant: !underpowered && diff < 0 && decisionP <= alpha,
    improved: !underpowered && diff > 0 && decisionP <= alpha,
    underpowered,
    minSamples: MIN_SIGNIFICANCE_SAMPLES,
    p,
    paired,
    basis,
    decisionP,
    z,
    samples: bs,
    cases: b.cases,
    perCase: Math.max(1, Math.round(b.total / b.cases)),
    mdd: minDetectable(b.passed + c.passed, b.total + c.total, Math.max(b.total, c.total)),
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
      // 样本量几百、两侧通过率又接近时，权重的绝对值就会顶到 double 上限（实测
      // 46.7% vs 53.3% 各 300 次采样，峰值越线一次）：整体等比缩小即可 ——
      // 要的是 tail/total 这个比值，绝对值无所谓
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
