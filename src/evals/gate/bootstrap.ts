/**
 * 连续指标（成本 / token）的**配对 bootstrap**。
 *
 * 通过率有自己的检验（`paired.ts` 的符号翻转置换）；成本与 token 此前只有一个
 * 点估计阈值（涨 >10% 就否决）。两者的问题形状不同：
 *
 * - token 是**有噪的连续量**，同一条用例跑两次就能差出 20%；一条话痨用例的波动
 *   足以把全轮 token 抬高 15%，而资产其实一个字没改。
 * - 点估计的「总和的比」把「一条用例变贵」与「每条用例都变贵」读成同一个数 ——
 *   前者是噪声，后者才是退化。
 *
 * 所以这里以**用例为配对单元**重采样：同一条用例的基线与候选读数一起被抽中或一起
 * 不被抽中（配对保留），统计量是「总和之比」。零假设是「总成本没有上升」
 * （ratio ≤ 1），单侧 p = 重采样里 ratio ≤ 1 的比例（加一平滑）。固定种子、固定
 * 次数，同一份数据永远给同一个 p —— 门必须可复现。
 */
export interface PairedCostSample {
  readonly base: number;
  readonly cand: number;
}

export interface PairedBootstrapResult {
  /** 参与重采样的配对数（用例条数） */
  readonly cases: number;
  /** 点估计：候选总和 / 基线总和 */
  readonly ratio: number;
  /** 2.5% 与 97.5% 分位（比值的 95% 区间） */
  readonly low: number;
  readonly high: number;
  /** 单侧 p：H0 = 候选不比基线贵（ratio ≤ 1） */
  readonly p: number;
  readonly resamples: number;
}

export const BOOTSTRAP_RESAMPLES = 4000;
/** 判「这个涨幅是不是系统性」的最少配对数；少于它退回点估计（见 cost.ts） */
export const MIN_BOOTSTRAP_CASES = 3;
const DEFAULT_SEED = 0x9e3779b9;

/** mulberry32：小而确定的 PRNG（跨平台同结果，不依赖 Math.random） */
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 总和之比；基线为 0 时：候选也为 0 → 1，否则 Infinity */
function ratioOf(base: number, cand: number): number {
  if (base <= 0) return cand <= 0 ? 1 : Number.POSITIVE_INFINITY;
  return cand / base;
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 1;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))));
  return sorted[i] ?? 1;
}

export function pairedRatioBootstrap(
  samples: readonly PairedCostSample[],
  opts: { resamples?: number; seed?: number } = {},
): PairedBootstrapResult {
  const n = samples.length;
  const baseSum = samples.reduce((s, x) => s + x.base, 0);
  const candSum = samples.reduce((s, x) => s + x.cand, 0);
  const ratio = ratioOf(baseSum, candSum);
  if (n === 0) {
    return { cases: 0, ratio, low: ratio, high: ratio, p: 1, resamples: 0 };
  }
  const B = Math.max(1, opts.resamples ?? BOOTSTRAP_RESAMPLES);
  const rng = makeRng(opts.seed ?? DEFAULT_SEED);
  const ratios: number[] = [];
  let leOne = 0;
  for (let b = 0; b < B; b++) {
    let sb = 0;
    let sc = 0;
    for (let i = 0; i < n; i++) {
      const pick = samples[Math.floor(rng() * n) % n] as PairedCostSample;
      sb += pick.base;
      sc += pick.cand;
    }
    const r = ratioOf(sb, sc);
    ratios.push(r);
    if (r <= 1) leOne++;
  }
  ratios.sort((a, b) => a - b);
  return {
    cases: n,
    ratio,
    low: quantile(ratios, 0.025),
    high: quantile(ratios, 0.975),
    p: (leOne + 1) / (B + 1),
    resamples: B,
  };
}
