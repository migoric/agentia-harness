/**
 * 通过率不变时的「更贵」判据 —— 从 `gate.ts` 拆出（行数守卫）。
 *
 * 规则还是字典序里那一条：通过率没升，成本（或成本不可比时的 token）涨超阈值 ⇒
 * 否决。2026-12-16 升级：涨幅要**过配对 bootstrap**（见 `bootstrap.ts`）。
 * 用例 ≥ 3 条时先问「这个涨幅是不是一条用例的波动」：bootstrap 单侧 p > α 就按
 * 点估计放行并记录（`*_not_significant`，与 `pass_rate_dropped_not_significant`
 * 同一立场）；用例不足 3 条不加统计前提（p 值在那样的样本上没有意义，与
 * `MIN_SIGNIFICANCE_SAMPLES` 同一条口径）。
 */
import { usd } from '../../util/usd.js';
import type { CaseResult } from '../types.js';
import { MIN_BOOTSTRAP_CASES, pairedRatioBootstrap } from './bootstrap.js';
import type { GateOptions } from './gate-types.js';

export interface CostFacts {
  readonly base: ReadonlyMap<string, CaseResult>;
  readonly cand: ReadonlyMap<string, CaseResult>;
  readonly compared: readonly string[];
  readonly costDelta: number | undefined;
  readonly tokenDelta: number;
  readonly baseCost: number;
  readonly candCost: number;
  readonly passRatePct: string;
  readonly scopeNote: string;
}

export interface CostVerdict {
  readonly ok: boolean;
  readonly code:
    | 'cost_regression'
    | 'token_regression'
    | 'cost_regression_not_significant'
    | 'token_regression_not_significant';
  readonly reason: string;
}

interface Metric {
  readonly kind: 'cost' | 'token';
  readonly delta: number;
  readonly threshold: number;
  readonly detail: string;
  readonly pairs: readonly { readonly base: number; readonly cand: number }[];
}

function metricOf(f: CostFacts, opts: GateOptions): Metric | undefined {
  const maxToken = opts.maxTokenGrowth ?? 0.1;
  const maxCost = opts.maxCostGrowth ?? maxToken;
  if (f.costDelta !== undefined) {
    if (f.costDelta <= maxCost) return undefined;
    return {
      kind: 'cost',
      delta: f.costDelta,
      threshold: maxCost,
      detail: `${usd(f.baseCost)} → ${usd(f.candCost)}`,
      pairs: f.compared.flatMap((n) => {
        const b = f.base.get(n)?.costUsd;
        const c = f.cand.get(n)?.costUsd;
        return b === undefined || c === undefined ? [] : [{ base: b, cand: c }];
      }),
    };
  }
  if (f.tokenDelta <= maxToken) return undefined;
  const pairs = f.compared.flatMap((n) => {
    const b = f.base.get(n)?.tokens;
    const c = f.cand.get(n)?.tokens;
    return b === undefined || c === undefined ? [] : [{ base: b, cand: c }];
  });
  const baseTotal = pairs.reduce((s, p) => s + p.base, 0);
  const candTotal = pairs.reduce((s, p) => s + p.cand, 0);
  return {
    kind: 'token',
    delta: f.tokenDelta,
    threshold: maxToken,
    detail: `${baseTotal} → ${candTotal}（成本不可比，按 token 判）`,
    pairs,
  };
}

/** 通过率没变时判「更贵」；没到阈值返回 `undefined`（让调用方走 pass） */
export function costRegressionOf(f: CostFacts, opts: GateOptions): CostVerdict | undefined {
  const m = metricOf(f, opts);
  if (m === undefined) return undefined;
  const alpha = opts.alpha ?? 0.05;
  const label = m.kind === 'cost' ? '成本' : 'token';
  const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
  const pairCount = m.pairs.length;
  const useBootstrap = pairCount >= MIN_BOOTSTRAP_CASES;
  const boot = useBootstrap ? pairedRatioBootstrap(m.pairs) : undefined;
  if (boot !== undefined && boot.p > alpha) {
    const ci = `${boot.low.toFixed(2)}–${boot.high.toFixed(2)}`;
    return {
      ok: true,
      code:
        m.kind === 'cost' ? 'cost_regression_not_significant' : 'token_regression_not_significant',
      reason:
        `通过率没变（${f.passRatePct}）但${label} 涨了 ${pct(m.delta)}（${m.detail}，阈值 ${(m.threshold * 100).toFixed(0)}%）；` +
        `配对 bootstrap p=${boot.p.toFixed(3)} > ${alpha.toFixed(2)}（${boot.cases} 条用例，比值 95% 区间 ${ci}）—— ` +
        `这个涨幅在用例波动范围内，按点估计放行并记录${f.scopeNote}`,
    };
  }
  const proof =
    boot === undefined
      ? ''
      : `；配对 bootstrap p=${boot.p.toFixed(3)} ≤ ${alpha.toFixed(2)}（${boot.cases} 条用例）`;
  return {
    ok: false,
    code: m.kind === 'cost' ? 'cost_regression' : 'token_regression',
    reason:
      `通过率没变（${f.passRatePct}）但${label} 涨了 ${pct(m.delta)}` +
      `（${m.detail}，阈值 ${(m.threshold * 100).toFixed(0)}%${f.scopeNote}${proof}）`,
  };
}
