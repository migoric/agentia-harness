import type { RouteSlice } from './report-types.js';
import type { CaseResult } from './types.js';

/**
 * 路由分片 —— 「路由准确率掉了」到底是谁被抢了。
 *
 * 全局 `routeAccuracy` 是一个比值，它只在**总数**上回答「有没有变差」。而描述改动的
 * 典型坏形状恰恰是**转移**：A 的流量被 B 抢走，总体准确率可能只掉 2pt，看起来像噪声，
 * 实际上是这个 agent 从此不再被选中 —— 而下一轮读账本的人只看到「路由准确率下降」，
 * 不知道是哪个 agent、也不知道该看哪几条用例。
 *
 * 分片只做**可见性**，判决仍是全局那一条 + 这一条里的「某条路由掉了」：两者都按
 * 用例级命中率算，不做加权，也不给小样本打折 —— 路由是确定性的（同一份资产、同一条
 * 用例，派给谁是稳定的），掉一条就是一条的真实变化，不像通过率那样有采样抖动。
 */
export function routeSlices(cases: readonly CaseResult[]): readonly RouteSlice[] | undefined {
  const known = cases.filter(
    (c) => typeof c.expectRoute === 'string' && typeof c.routedTo === 'string',
  );
  if (known.length === 0) return undefined;
  const byRoute = new Map<string, { total: number; hit: number }>();
  for (const c of known) {
    const route = c.expectRoute ?? '';
    const acc = byRoute.get(route) ?? { total: 0, hit: 0 };
    acc.total += 1;
    if (c.routedTo === c.expectRoute) acc.hit += 1;
    byRoute.set(route, acc);
  }
  return [...byRoute.entries()]
    .map(([route, acc]) => ({
      route,
      cases: acc.total,
      hit: acc.hit,
      accuracy: acc.hit / acc.total,
    }))
    .sort((a, b) => a.route.localeCompare(b.route));
}

/** 一条路由的下降：`before → after`，带用例数（读者据此判断这是不是 1 条用例的抖动） */
export interface RouteDrop {
  readonly route: string;
  readonly before: number;
  readonly after: number;
  readonly cases: number;
}

/**
 * 两边都测过的路由里，准确率掉下来的那些。
 *
 * `cases` 取**两边较小的那个**：候选少跑了一条时，下降的置信度更低，报出来的数字
 * 应当跟着变小，而不是拿基线那个更大的分母显得更有依据。
 */
export function routeDrops(
  before: readonly RouteSlice[] | undefined,
  after: readonly RouteSlice[] | undefined,
): readonly RouteDrop[] {
  if (before === undefined || after === undefined) return [];
  const out: RouteDrop[] = [];
  for (const b of before) {
    const a = after.find((x) => x.route === b.route);
    if (a === undefined) continue;
    if (a.accuracy < b.accuracy) {
      out.push({
        route: b.route,
        before: b.accuracy,
        after: a.accuracy,
        cases: Math.min(b.cases, a.cases),
      });
    }
  }
  return out;
}

/** 进 `reason` 的那一句（没有下降时返回 undefined） */
export function routeDropNote(
  before: readonly RouteSlice[] | undefined,
  after: readonly RouteSlice[] | undefined,
): string | undefined {
  const drops = routeDrops(before, after);
  if (drops.length === 0) return undefined;
  const detail = drops
    .map(
      (d) =>
        `${d.route} ${(d.before * 100).toFixed(0)}% → ${(d.after * 100).toFixed(0)}%` +
        `（${d.cases} 条用例）`,
    )
    .join('；');
  return `路由准确率在这些目标上下降：${detail}`;
}
