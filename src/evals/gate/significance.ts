import type { EvalReport } from '../types.js';

/**
 * 「这次下降是真的吗」—— 唯一一处给 `gate` 的否决权加统计前提的地方。
 *
 * 单拆一个模块的理由不是行数：它是**纯函数 + 纯统计**，与「谁该被否决」是两件事。
 * 混在 `gate.ts` 里时它只能经由门被间接测到（要造两份完整报告才验证得到一个 z 值），
 * 而那正是最容易写错、又最难发现的一块。
 */

/**
 * 判「显著」的采样下限。
 *
 * 2 次采样能算出一个 z 值，但那个数撑不起「不显著 ⇒ 没问题」的结论：每条用例只有
 * 两个观测时，一条用例从 2/2 掉到 1/2 就让汇总掉 3pt，而 z 检验的独立性假设恰好
 * 在这个尺度上最站不住（同一条用例的两次采样不独立）。于是 n=2 的实际效果是
 * **更容易把真退步判成噪声** —— 方向与门「宁可错拒、不可放过」的取舍相反。
 *
 * 3 是能同时做两件事的下限：一条用例内部出现「部分失败」（3 次里 1 次挂）时，
 * 汇总里至少有 33% 的位移，z 才有机会过临界值。要更稳就继续加，这个数只保证
 * 「不算白跑」。
 */
export const MIN_SIGNIFICANCE_SAMPLES = 3;

/**
 * 通过率下降**是否显著** —— 两比例的单侧 z 检验（α=0.05，z 临界值 -1.645）。
 *
 * 为什么需要这一步：没有它，`--repeat` 白跑。一次 3 采样的 3/3 → 2/3 会被读成
 * 「下降 33pt」而硬否决，而它完全可能是同一分布的两次抽样。
 *
 * 四个刻意的边界：
 *
 * 1. **两边采样数必须相同且 ≥ 2**，否则返回 `undefined`（退回按点估计判）。
 *    采样数不同意味着两边调优不一致 —— 那不是统计问题，是实验设计问题，
 *    拿它算 z 值只会给一个「看起来严谨」的错数。
 * 2. **只统计被比对的用例**。`shared` 给定时就是交集 —— 此前这里直接返回
 *    `undefined`，理由是「评测集变了才是真正的信息」；但那条信息由
 *    `case_set_changed` 单独负责，能走到这一步说明调用方**显式放行**了集合差异
 *    （`allowCaseSetChange`），此时按交集做检验是唯一有意义的口径。
 * 3. **`se === 0` 判显著**：两边都 100% 通过时 se 会算出 0（浮点下可能是极小值），
 *    此时任何下降都是真实的（同样的次数、同样的样本，少过了一次）。
 * 4. **采样数 < `MIN_SIGNIFICANCE_SAMPLES` 时如实标 `underpowered`**，不给
 *    「不显著」这个结论 —— 见那个常量的注释。`significant` 此时为 false，
 *    调用方必须读 `underpowered` 才知道自己拿到的是「没差异」还是「测不出来」。
 */
export function significance(
  baseline: EvalReport,
  candidate: EvalReport,
  shared: readonly string[] | null = null,
):
  | {
      readonly significant: boolean;
      readonly underpowered: boolean;
      readonly minSamples: number;
      readonly z: number;
      readonly samples: number;
      readonly baseRate: string;
      readonly candRate: string;
    }
  | undefined {
  const bs = baseline.samples;
  const cs = candidate.samples;
  if (bs === undefined || cs === undefined || bs < 2 || bs !== cs) return undefined;

  const b = countSamples(baseline, shared);
  const c = countSamples(candidate, shared);
  if (b === undefined || c === undefined) return undefined;

  // 合并比例：H0 之下两边是同一个 p，用合并估计算标准误（而不是各自算再加）
  const pool = (b.passed + c.passed) / (b.total + c.total);
  const se = Math.sqrt(pool * (1 - pool) * (1 / b.total + 1 / c.total));
  const diff = c.passed / c.total - b.passed / b.total;
  const z = se === 0 ? (diff < 0 ? Number.NEGATIVE_INFINITY : 0) : diff / se;
  const underpowered = bs < MIN_SIGNIFICANCE_SAMPLES;

  return {
    significant: !underpowered && z < -1.645,
    underpowered,
    minSamples: MIN_SIGNIFICANCE_SAMPLES,
    z,
    samples: bs,
    baseRate: `${b.passed}/${b.total}`,
    candRate: `${c.passed}/${c.total}`,
  };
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
