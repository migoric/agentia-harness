/**
 * 业务域切片（`tags`）的退步判据 —— 全局通过率没变差时，病可能只长在一个域里。
 *
 * 旧规则是「分片只做可见性，不参与否决」，理由是域切片常常只有 3~5 条用例，
 * 掉 1 条就是 -20pt，逐片判会疯狂假阳性。这条理由在**没有统计校正的小样本**上
 * 成立，但它也留下一个真实的盲区：一个域整体从 100% 掉到 40%、另有几个域在涨，
 * 全局通过率持平，「没有任何用例由过变挂」时门会放行这次改动。
 *
 * 升级后的三条约束把假阳性压回去，同时补上盲区：
 * 1. **最小片大小**：少于 `minCases`（缺省 5）条用例的域不判；
 * 2. **配对检验**：切片内逐用例做符号翻转置换检验（`paired.ts`），不是只比点估计；
 * 3. **多重比较校正**：对所有可测切片做 Bonferroni（阈值 `α / 切片数`）。
 *
 * 只否决**下降**的切片；切片上升不构成放行理由（全局门仍按原字典序判）。
 */

import type { EvalReport } from '../types.js';
import { pairedCells, pairedFromCells } from './paired.js';
import { ALPHA } from './significance.js';

/** 少于这么多条用例的域切片不参与判据（只做页面可见性） */
export const DEFAULT_SLICE_MIN_CASES = 5;

export interface SliceGateOptions {
  readonly minCases?: number;
  readonly alpha?: number;
}

export interface SliceFinding {
  readonly tag: string;
  readonly cases: number;
  readonly baseRate: number;
  readonly candRate: number;
  readonly delta: number;
  /** 切片内配对检验的单侧 p 值 */
  readonly p: number;
  /** Bonferroni 校正后的阈值（`alpha / 切片数`） */
  readonly threshold: number;
  readonly significant: boolean;
  readonly method: 'exact' | 'monte-carlo';
}

export interface SliceGateResult {
  /** 纳入检验的切片数（校正的分母） */
  readonly tested: number;
  readonly findings: readonly SliceFinding[];
  /** 通过校正后仍显著的下降切片，按 p 升序 */
  readonly regressed: readonly SliceFinding[];
}

/**
 * 逐个业务域切片判退步。
 *
 * 返回 `undefined` = 没有任何切片达到最小片大小（或没有标签）—— 此时不做判据。
 * 用例标签取**基线**的（与 `tagImpactOf` 同一条理由：可比性判据保证用例集一致，
 * 即便放行集合差异，「原来属于哪个域」也该按基线的定义看）。
 */
export function sliceGateOf(
  baseline: EvalReport,
  candidate: EvalReport,
  shared: readonly string[] | null,
  opts: SliceGateOptions = {},
): SliceGateResult | undefined {
  const minCases = Math.max(2, opts.minCases ?? DEFAULT_SLICE_MIN_CASES);
  const alpha = opts.alpha ?? ALPHA;
  const candNames = new Set(candidate.cases.map((c) => c.name));
  const names = (shared ?? baseline.cases.map((c) => c.name)).filter((n) => candNames.has(n));
  const groups = new Map<string, string[]>();
  for (const c of baseline.cases) {
    if (!names.includes(c.name)) continue;
    for (const tag of c.tags ?? []) {
      const list = groups.get(tag) ?? [];
      list.push(c.name);
      groups.set(tag, list);
    }
  }
  const usable: { tag: string; cells: ReturnType<typeof pairedCells> }[] = [];
  for (const [tag, list] of groups) {
    if (list.length < minCases) continue;
    const cells = pairedCells(baseline, candidate, list);
    if (cells === undefined || cells.length < minCases) continue;
    usable.push({ tag, cells });
  }
  if (usable.length === 0) return undefined;
  const threshold = alpha / usable.length;
  const findings: SliceFinding[] = usable
    .map(({ tag, cells }) => {
      const list = cells ?? [];
      const baseValid = list.reduce((s, c) => s + c.baseValid, 0);
      const candValid = list.reduce((s, c) => s + c.candValid, 0);
      const basePassed = list.reduce((s, c) => s + c.basePassed, 0);
      const candPassed = list.reduce((s, c) => s + c.candPassed, 0);
      const baseRate = baseValid === 0 ? 0 : basePassed / baseValid;
      const candRate = candValid === 0 ? 0 : candPassed / candValid;
      const delta = candRate - baseRate;
      const paired = pairedFromCells(list);
      const p = paired?.p ?? 1;
      return {
        tag,
        cases: list.length,
        baseRate,
        candRate,
        delta,
        p,
        threshold,
        significant: delta < 0 && p <= threshold,
        method: paired?.method ?? 'exact',
      };
    })
    .sort((a, b) => a.p - b.p || a.tag.localeCompare(b.tag));
  return { tested: usable.length, findings, regressed: findings.filter((f) => f.significant) };
}
