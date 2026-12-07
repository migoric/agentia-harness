/**
 * 探针用的最小报告形状 —— 只填**判定真的会读**的那些字段。
 *
 * 为什么不复用 `runSuite` 造真报告：探针必须零成本、零网络、可在一台没有凭据的
 * 机器上重跑（部署产物上也要能跑）。而判定链是纯函数，它读的只有 `cases` 的名字、
 * `passed`、`tokens`、成本读数与路由分片 —— 造这五样就够了。
 *
 * 刻意**不**给 `caseFingerprint`、`menuHashes`、`model` 这些字段：缺席是探针要覆盖的
 * 一半现实（老报告、远程报告、没挂工具的工程都缺席），填上反而把「缺席时门怎么判」
 * 这条路测掉了。
 */

import type { CaseResult, EvalReport, RouteSlice } from '../../evals/types.js';

/** 一条用例：通过与否 + 花多少 token；路由用例额外给「期望派给谁 / 派对了没有」 */
export interface CaseSpec {
  readonly name: string;
  readonly passed: boolean;
  /** 这条花了多少 token（缺省 1000）—— 成本判据靠它 */
  readonly tokens?: number;
  /**
   * 采样数（`--repeat`）。给这一项时必须同时给 `passedSamples`。
   *
   * 存在的理由：`通过率涨了但没有任何用例翻转` 这个形状**只能**在重复采样下出现
   * （单次采样时「没用例翻转」等价于「通过率没变」）。少了它，探针就测不到
   * 2026-12-02 那条真事故。
   */
  readonly samples?: number;
  readonly passedSamples?: number;
  /** 这条用例声明了期望路由（写进报告的 `expectRoute`） */
  readonly route?: string;
  /** 这条用例在路由上到底派对了没有（只在给了 `route` 时有意义） */
  readonly routed?: boolean;
  /** 失败理由（断言原文）；通过时为空 */
  readonly failures?: readonly string[];
}

export function caseOf(spec: CaseSpec): CaseResult {
  return {
    name: spec.name,
    task: `探针用例 ${spec.name}`,
    passed: spec.passed,
    failures: spec.passed ? [] : (spec.failures ?? [`${spec.name} 的断言没过`]),
    ...(spec.samples === undefined
      ? {}
      : {
          samples: spec.samples,
          passedSamples: spec.passedSamples ?? (spec.passed ? spec.samples : 0),
          // 探针不造崩掉的采样：`brokenSamples` 缺席的读法是「不知道」，
          // 而「知道没崩」要多写一个 0 —— 少写一个字段就少一处与真报告的分叉
          brokenSamples: 0,
        }),
    tokens: spec.tokens ?? 1000,
    // `undefined` 而不是 0：0 是「有读数且真的免费」，与「没有读数」不是一回事
    costUsd: undefined,
    iterations: 1,
    durationMs: 1,
    stopReason: 'end_turn',
    excerpt: spec.passed ? '' : `${spec.name} 的最终文本`,
    skills: [],
    subagents: [],
    ...(spec.route === undefined
      ? {}
      : {
          expectRoute: spec.route,
          // 派错时给一个**别的** agentId，不是缺席：缺席 = 没测到，会被排除出分母，
          // 于是「塌缩成同一个 agent」这条最该被看见的形状反而统计不到
          routedTo: spec.routed === true ? spec.route : `${spec.route}-wrong`,
        }),
  };
}

/** 路由分片：把同一 `route` 的用例聚成一条 —— 与 `report/route-slices.ts` 同一口径 */
export function routeSlicesOf(specs: readonly CaseSpec[]): RouteSlice[] {
  const byRoute = new Map<string, { cases: number; hit: number }>();
  for (const s of specs) {
    if (s.route === undefined) continue;
    const hit = byRoute.get(s.route) ?? { cases: 0, hit: 0 };
    hit.cases += 1;
    if (s.routed === true) hit.hit += 1;
    byRoute.set(s.route, hit);
  }
  return [...byRoute.entries()].map(([route, v]) => ({
    route,
    cases: v.cases,
    hit: v.hit,
    accuracy: v.cases === 0 ? 0 : v.hit / v.cases,
  }));
}

/**
 * 一份报告。`passRate` 按用例级算 —— 探针不开重复采样，两者数值相同，
 * 而用例级让「3 条里 2 条过 = 0.667」一眼可核对。
 *
 * `assetFingerprint` 缺省两边相同：指纹不同会让门记一句「资产变过」的附注，
 * 那是探针不关心、却会混进 `reason` 的噪声。要测那条时显式给不同的值。
 */
export function reportOf(
  specs: readonly CaseSpec[],
  opts: { readonly assetFingerprint?: string } = {},
): EvalReport {
  const cases = specs.map(caseOf);
  const passed = specs.filter((s) => s.passed).length;
  const total = specs.length;
  const tokens = specs.reduce((sum, s) => sum + (s.tokens ?? 1000), 0);
  // 有采样数时按**样本级**算通过率（与 `report/aggregate.ts` 同一口径）：用例级比值
  // 会看不见「同一条用例多过一次」，而那个位移正是 P1 要测的东西
  const sampled = specs.every((s) => s.samples !== undefined);
  const samples = specs.reduce((sum, s) => sum + (s.samples ?? 0), 0);
  const passedSamples = specs.reduce(
    (sum, s) => sum + (s.passedSamples ?? (s.passed ? (s.samples ?? 1) : 0)),
    0,
  );
  return {
    total,
    passed,
    passRate: sampled
      ? samples === 0
        ? 0
        : passedSamples / samples
      : total === 0
        ? 0
        : passed / total,
    ...(sampled ? { samples: specs[0]?.samples } : {}),
    tokens,
    costUsd: 0,
    // 成本一律按「没有读数」声明：这样截止判定走 token 那条，不会被一个假的 0 美元
    // 当成「两边都免费、成本没涨」
    costKnown: false,
    cases,
    assetFingerprint: opts.assetFingerprint ?? 'probe-assets',
    agent: 'main',
    skillHits: [],
    ...(specs.some((s) => s.route !== undefined)
      ? {
          routeSlices: routeSlicesOf(specs),
          routeCases: specs.filter((s) => s.route !== undefined).length,
          routeAccuracy:
            specs.filter((s) => s.route !== undefined && s.routed === true).length /
            specs.filter((s) => s.route !== undefined).length,
        }
      : {}),
  };
}
