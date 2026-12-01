import type { CaseResult } from '../types.js';
import type { RouteSlice } from './report-types.js';

/**
 * 路由分片 —— 「路由准确率掉了」到底是谁被抢了。
 *
 * 全局 `routeAccuracy` 是一个比值，它只在**总数**上回答「有没有变差」。而描述改动的
 * 典型坏形状恰恰是**转移**：A 的流量被 B 抢走，总体准确率可能只掉 2pt，看起来像噪声，
 * 实际上是这个 agent 从此不再被选中 —— 而下一轮读账本的人只看到「路由准确率下降」，
 * 不知道是哪个 agent、也不知道该看哪几条用例。
 *
 * 分片只做**可见性**，判决仍是全局那一条 + 这一条里的「某条路由掉了」：两者都按
 * 用例级命中率算，不做加权，也不给小样本打折。
 *
 * **「路由是确定性的」只对规则式路由成立。** 真实的意图层是 LLM 派单
 * （agentia-service 的 `src/intent/`），同一份资产、同一条用例两次可能派给不同的人。
 * 所以这里把两件事分开：
 * - **命中**按保守口径（有分歧的那条不算命中，宁可错拒）；
 * - **判决**只认没有分歧的下降（有分歧的单独报一句、不参与否决）——
 *   与 `case_regression_flaky` 同一条纪律：看见了，但不拿它当判据。
 */
export function routeSlices(cases: readonly CaseResult[]): readonly RouteSlice[] | undefined {
  const known = cases.filter(
    (c) => typeof c.expectRoute === 'string' && typeof c.routedTo === 'string',
  );
  if (known.length === 0) return undefined;
  const byRoute = new Map<string, { total: number; hit: number; disagreement: number }>();
  for (const c of known) {
    const route = c.expectRoute ?? '';
    const acc = byRoute.get(route) ?? { total: 0, hit: 0, disagreement: 0 };
    acc.total += 1;
    const noisy = (c.routeDisagreement ?? 0) > 0;
    if (noisy) acc.disagreement += 1;
    // 有分歧的不算命中：3 次里 2 次派对，仍然是「这个 agent 有时不被选中」
    if (c.routedTo === c.expectRoute && !noisy) acc.hit += 1;
    byRoute.set(route, acc);
  }
  return [...byRoute.entries()]
    .map(([route, acc]) => ({
      route,
      cases: acc.total,
      hit: acc.hit,
      accuracy: acc.hit / acc.total,
      ...(acc.disagreement > 0 ? { disagreement: acc.disagreement } : {}),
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
 *
 * `noisy` 分档：
 * - `false`（默认）= 两边都没有采样分歧 ⇒ 这是一次**确定的**下降，可以否决；
 * - `true` = 至少一侧有分歧 ⇒ 可能只是这次采样派歪了，只报不算。
 */
function drops(
  before: readonly RouteSlice[] | undefined,
  after: readonly RouteSlice[] | undefined,
  noisy: boolean,
): readonly RouteDrop[] {
  if (before === undefined || after === undefined) return [];
  const out: RouteDrop[] = [];
  for (const b of before) {
    const a = after.find((x) => x.route === b.route);
    if (a === undefined) continue;
    if (a.accuracy >= b.accuracy) continue;
    const isNoisy = (b.disagreement ?? 0) > 0 || (a.disagreement ?? 0) > 0;
    if (isNoisy !== noisy) continue;
    out.push({
      route: b.route,
      before: b.accuracy,
      after: a.accuracy,
      cases: Math.min(b.cases, a.cases),
    });
  }
  return out;
}

/** 确定的下降（无分歧）—— 这一条可以否决 */
export function routeDrops(
  before: readonly RouteSlice[] | undefined,
  after: readonly RouteSlice[] | undefined,
): readonly RouteDrop[] {
  return drops(before, after, false);
}

/** 有分歧的下降 —— 看见了，但不作判据 */
export function noisyRouteDrops(
  before: readonly RouteSlice[] | undefined,
  after: readonly RouteSlice[] | undefined,
): readonly RouteDrop[] {
  return drops(before, after, true);
}

function describe(list: readonly RouteDrop[]): string {
  return list
    .map(
      (d) =>
        `${d.route} ${(d.before * 100).toFixed(0)}% → ${(d.after * 100).toFixed(0)}%` +
        `（${d.cases} 条用例）`,
    )
    .join('；');
}

/** 进 `reason` 的那一句（没有**确定**下降时返回 undefined） */
export function routeDropNote(
  before: readonly RouteSlice[] | undefined,
  after: readonly RouteSlice[] | undefined,
): string | undefined {
  const d = routeDrops(before, after);
  if (d.length === 0) return undefined;
  return `路由准确率在这些目标上下降：${describe(d)}`;
}

/**
 * 有分歧的下降：一句话说明「看见了，但这条不算」。
 *
 * 必须写出来而不是静默丢掉 —— 读者看到「什么都没说」会以为路由没动过，而实际上
 * 它动了、只是读数不可判；下一次它变成确定下降时，这份记录就是那处变化的前史。
 */
export function noisyRouteNote(
  before: readonly RouteSlice[] | undefined,
  after: readonly RouteSlice[] | undefined,
): string | undefined {
  const d = noisyRouteDrops(before, after);
  if (d.length === 0) return undefined;
  return `路由在这些目标上有下降，但采样派单不一致（LLM 派单的抖动），不作判据：${describe(d)}`;
}
