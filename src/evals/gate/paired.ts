/**
 * 配对检验 —— 把「同一条用例基线过没过、候选过没过」当成**同一个观测单元**。
 *
 * 此前的显著性只看两个边际量（两边的总通过数），把每条用例的重复采样当成互相独立
 * 的观测。可同一批用例在基线与候选里共享同一份任务与同一段提示词：难的还是难、
 * 容易的还是容易。忽略这层配对，标准差里混进了「用例难度」的方差，检验既会
 * **少报**（各用例一致地每项掉一点，边际检验看不见）也会**错报**（少数硬用例抖动
 * 被当成整体退步）。
 *
 * 这里的做法是对每条用例的「候选通过比例 − 基线通过比例」做**符号翻转置换检验**：
 * 零假设下基线与候选在每条用例上可交换，每条用例的符号独立等概率 ±1。统计量是
 * 等权的平均差（用例是实验单元，不是采样次数）：
 *
 * - 用例数 ≤ 14 时**精确枚举** 2^n 种符号组合（最多 16384 次，微秒级）；
 * - 否则用固定种子的 Monte Carlo 4000 次重抽（`(hits+1)/(B+1)`，结果可复现，
 *   对同一份数据永远给同一个 p，账本与结论才能对账）。
 *
 * 单侧 p：朝观察到的方向取尾（下降看左边，上升看右边）。符号全为同一方向时
 * p = 1/2^n —— 「每条用例都变差」在两条用例上只能给出 0.25，不会把小样本的
 * 一致变化吹成显著。
 */

import { validSamplesOf } from '../run/broken.js';
import type { CaseResult, EvalReport } from '../types.js';

/** 一条用例在两边各自的通过情况（比例都在 [0,1]，分母是跑成的采样数） */
export interface PairedCell {
  readonly name: string;
  readonly basePassed: number;
  readonly baseValid: number;
  readonly candPassed: number;
  readonly candValid: number;
}

export interface PairedTestResult {
  /** 单侧符号翻转置换检验 p 值 */
  readonly p: number;
  /** 纳进检验的用例对数 */
  readonly cases: number;
  /** 候选比基线低的用例数（下降方向） */
  readonly down: number;
  /** 候选比基线高的用例数（上升方向） */
  readonly up: number;
  readonly method: 'exact' | 'monte-carlo';
}

/** 精确枚举的用例上限（2^14 = 16384 种符号组合） */
const EXACT_MAX = 14;
/** Monte Carlo 重抽次数（固定种子，结果可复现） */
const RESAMPLES = 4000;

/**
 * 单条用例的通过比例；有 `samples` 时用有效采样作分母（崩掉的采样不是读数，
 * 见 `validSamplesOf`），没有时退回 `passed` 的 0/1。
 */
function rateOf(c: CaseResult): { passed: number; valid: number } | undefined {
  if (c.samples === undefined) return { passed: c.passed ? 1 : 0, valid: 1 };
  const valid = validSamplesOf(c);
  if (valid === undefined || valid === 0) return undefined;
  const passed = Math.min(c.passedSamples ?? (c.passed ? 1 : 0), valid);
  return { passed, valid };
}

/**
 * 取出一批同名用例的两边读数；有任何一条取不到比例就返回 `undefined` ——
 * 配对检验要求**每一对都完整**，缺一对等于链子断了一环。
 */
export function pairedCells(
  baseline: EvalReport,
  candidate: EvalReport,
  names: readonly string[],
): readonly PairedCell[] | undefined {
  const base = new Map(baseline.cases.map((c) => [c.name, c]));
  const cand = new Map(candidate.cases.map((c) => [c.name, c]));
  const cells: PairedCell[] = [];
  for (const name of names) {
    const b = base.get(name);
    const c = cand.get(name);
    if (b === undefined || c === undefined) return undefined;
    const rb = rateOf(b);
    const rc = rateOf(c);
    if (rb === undefined || rc === undefined) return undefined;
    cells.push({
      name,
      basePassed: rb.passed,
      baseValid: rb.valid,
      candPassed: rc.passed,
      candValid: rc.valid,
    });
  }
  return cells;
}

/** 符号翻转：统计量是等权平均差 `mean(cand − base)` */
function signFlip(deltas: readonly number[]): {
  readonly p: number;
  readonly down: number;
  readonly up: number;
  readonly method: 'exact' | 'monte-carlo';
} {
  let down = 0;
  let up = 0;
  for (const d of deltas) {
    if (d < 0) down++;
    else if (d > 0) up++;
  }
  const nonzero = deltas.filter((d) => d !== 0);
  if (nonzero.length === 0) return { p: 1, down, up, method: 'exact' };
  const observed = nonzero.reduce((s, d) => s + d, 0);
  // 零假设下统计量对称；朝观察方向取尾
  const atLeastAsExtreme = (stat: number): boolean =>
    observed < 0 ? stat <= observed + 1e-12 : stat >= observed - 1e-12;
  if (nonzero.length <= EXACT_MAX) {
    const total = 2 ** nonzero.length;
    let hits = 0;
    for (let mask = 0; mask < total; mask++) {
      let stat = 0;
      for (let i = 0; i < nonzero.length; i++) {
        const d = nonzero[i] ?? 0;
        stat += (mask & (1 << i)) === 0 ? -d : d;
      }
      if (atLeastAsExtreme(stat)) hits++;
    }
    return { p: hits / total, down, up, method: 'exact' };
  }
  // xorshift32：种子由用例数导出，同一份数据永远得到同一个 p
  let seed = (0x9e3779b9 ^ nonzero.length) >>> 0;
  const next = (): number => {
    seed ^= seed << 13;
    seed >>>= 0;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    seed >>>= 0;
    return seed;
  };
  let hits = 0;
  for (let b = 0; b < RESAMPLES; b++) {
    let stat = 0;
    let bits = 0;
    for (let i = 0; i < nonzero.length; i++) {
      if (i % 32 === 0) bits = next();
      const d = nonzero[i] ?? 0;
      stat += (bits & (1 << (i % 32))) === 0 ? -d : d;
    }
    if (atLeastAsExtreme(stat)) hits++;
  }
  return { p: (hits + 1) / (RESAMPLES + 1), down, up, method: 'monte-carlo' };
}

/**
 * 一组配对单元（至少 2 对）的符号翻转检验。
 *
 * 返回 `undefined` = 少于 2 对 —— 一对的符号翻转只有 ± 两种取值，p 恒为 0.5，
 * 给不出任何信息（此时调用方应退回边际精确检验，见 `significance.ts`）。
 */
export function pairedFromCells(cells: readonly PairedCell[]): PairedTestResult | undefined {
  if (cells.length < 2) return undefined;
  const deltas = cells.map((c) =>
    c.baseValid === 0 || c.candValid === 0
      ? 0
      : c.candPassed / c.candValid - c.basePassed / c.baseValid,
  );
  const r = signFlip(deltas);
  return { p: r.p, cases: cells.length, down: r.down, up: r.up, method: r.method };
}

/** 两份报告在 `names` 上的配对检验；用例集合不全或比例缺失时返回 `undefined` */
export function pairedTest(
  baseline: EvalReport,
  candidate: EvalReport,
  names: readonly string[],
): PairedTestResult | undefined {
  const cells = pairedCells(baseline, candidate, names);
  return cells === undefined ? undefined : pairedFromCells(cells);
}
