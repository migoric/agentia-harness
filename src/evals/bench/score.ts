/**
 * 一把 arm 的成绩单：从一份 `EvalReport` 摘出榜单要显示的读数。
 *
 * 只做读与算，不碰模型也不写盘（可单测）。耗时取 `CaseResult.durationMs` 的
 * 最近秩分位（p50 / p95 / max）：用例级，不是采样级 —— 榜单读的是「这一臂跑完
 * 一条用例大概多久」，不是「一次调用延迟」。
 */
import type { EvalReport } from '../types.js';
import type { BenchArmResult, BenchArmSpec, BenchCaseCell, BenchTagSlice } from './types.js';

/** 最近秩分位（输入必须升序）；空 ⇒ undefined，绝不返回 NaN */
export function percentile(sortedAsc: readonly number[], p: number): number | undefined {
  const n = sortedAsc.length;
  if (n === 0) return undefined;
  const idx = Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1));
  return sortedAsc[idx];
}

/** 没跑成（失败 / 取消）的臂：保留形状，不伪造 0 分通过率之外的东西 */
export function emptyArm(
  spec: BenchArmSpec,
  status: 'failed' | 'cancelled',
  error?: string,
): BenchArmResult {
  return {
    id: spec.id,
    label: spec.label,
    model: spec.model ?? '—',
    agent: spec.agent ?? '—',
    status,
    total: 0,
    passed: 0,
    passRate: 0,
    costUsd: 0,
    costKnown: false,
    tokens: 0,
    cases: [],
    ...(error !== undefined ? { error } : {}),
  };
}

export function summarizeArm(
  spec: BenchArmSpec,
  report: EvalReport,
  reportName: string,
): BenchArmResult {
  const durations = report.cases
    .map((c) => c.durationMs)
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);
  const cases: BenchCaseCell[] = report.cases.map((c) => ({
    name: c.name,
    passed: c.passed,
    ...(c.samples !== undefined ? { samples: c.samples } : {}),
    ...(c.passedSamples !== undefined ? { passedSamples: c.passedSamples } : {}),
    durationMs: c.durationMs,
    tokens: c.tokens,
    ...(c.costUsd !== undefined ? { costUsd: c.costUsd } : {}),
    ...(c.tags !== undefined ? { tags: c.tags } : {}),
  }));
  const tagMap = new Map<string, { total: number; passed: number }>();
  for (const c of report.cases) {
    for (const tag of c.tags ?? []) {
      const cur = tagMap.get(tag) ?? { total: 0, passed: 0 };
      cur.total++;
      if (c.passed) cur.passed++;
      tagMap.set(tag, cur);
    }
  }
  const tags: readonly BenchTagSlice[] | undefined =
    tagMap.size === 0
      ? undefined
      : [...tagMap.entries()]
          .map(([tag, v]) => ({
            tag,
            total: v.total,
            passed: v.passed,
            passRate: v.total === 0 ? 0 : v.passed / v.total,
          }))
          .sort((a, b) => a.tag.localeCompare(b.tag));
  const p50Ms = percentile(durations, 0.5);
  const p95Ms = percentile(durations, 0.95);
  const maxMs = durations.length > 0 ? durations[durations.length - 1] : undefined;
  return {
    id: spec.id,
    label: spec.label,
    model: report.model ?? spec.model ?? '—',
    agent: report.agent,
    status: 'ok',
    report: reportName,
    total: report.total,
    passed: report.passed,
    passRate: report.passRate,
    ...(report.passRateLow !== undefined ? { passRateLow: report.passRateLow } : {}),
    ...(report.passRateHigh !== undefined ? { passRateHigh: report.passRateHigh } : {}),
    costUsd: report.costUsd,
    costKnown: report.costKnown,
    tokens: report.tokens,
    ...(p50Ms !== undefined ? { p50Ms } : {}),
    ...(p95Ms !== undefined ? { p95Ms } : {}),
    ...(maxMs !== undefined ? { maxMs } : {}),
    cases,
    ...(tags !== undefined ? { tags } : {}),
  };
}

/**
 * 榜单第一名的口径（写死在代码里而不是让页面自己排）：通过率优先；同率比成本，
 * 再比 p95 耗时，再比标签字典序。成本未知时按 0 排会在「都没定价」时退化成按
 * 耗时 —— 这也是为什么它排在耗时前面。
 */
export function bestArmOf(results: readonly BenchArmResult[]): string | undefined {
  const ok = results.filter((r) => r.status === 'ok');
  if (ok.length === 0) return undefined;
  const sorted = [...ok].sort(
    (a, b) =>
      b.passRate - a.passRate ||
      a.costUsd - b.costUsd ||
      (a.p95Ms ?? Number.MAX_SAFE_INTEGER) - (b.p95Ms ?? Number.MAX_SAFE_INTEGER) ||
      a.label.localeCompare(b.label),
  );
  return sorted[0]?.id;
}
