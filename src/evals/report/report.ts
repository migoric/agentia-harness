/**
 * 报告汇总：把逐条 `CaseResult` 聚成一份 `EvalReport`。
 *
 * 为什么从 `types.ts` 拆出来：那个文件是**类型**的单一来源，而这里是「怎么算」。
 * 两者混住会让类型文件越过 400 行的架构上限（也确实是这么被顶破的），
 * 而按「类型 / 聚合」切开之后，两个文件各自的内聚反而更清楚。
 *
 * 一条纪律贯穿全文件：**缺席 ≠ 零**。`costUsd` 缺席是「没有读数」不是「免费」；
 * `routeAccuracy` 缺席是「没测路由」不是「全派错」；`menuHashes` 缺席是「不知道」，
 * 而 `[]` 是「确认一条都没挂工具」。把两者压成一个数，回归门就会开始对噪声下结论。
 */

import type { CaseResult, EvalReport, ReportEnv, RouteSlice, SliceResult } from '../types.js';
import { aggregateHits, aggregateModels, unionOrUnknown } from './aggregate.js';
import { routeSlices } from './route-slices.js';

/**
 * 全部用例采了同样多次才有共同的区间分母；任何一条缺席或数值不同 ⇒ `undefined`。
 *
 * 为什么不允许「取最大/取平均」：区间回答的是「这个通过率有多稳」，而分母不一致时
 * 那个问题本身没有答案 —— 三条用例各跑 3 次与一条跑 3 次、两条跑 1 次，后者的
 * 有效样本量不是一个整数，硬凑一个数就会算出一个看不出问题的区间。
 */
function uniformSamples(cases: readonly CaseResult[]): number | undefined {
  const first = cases[0]?.samples;
  if (first === undefined) return undefined;
  return cases.every((c) => c.samples === first) ? first : undefined;
}

/**
 * Wilson score 区间（95%）。
 *
 * 选它而不是 `p ± 1.96·√(p(1-p)/n)`：后者在 p 贴近 0 或 1 时会算出越界的上下限
 * （负数或 >100%），而 RSI 长期运行在「几乎全过」这个角落。Wilson 在极端比例与
 * 小样本下都不越界，且 n 很小时会自动给出一个诚实的宽区间。
 *
 * `n === 0` 时返回 `[0, 1]` —— 「什么都不知道」的正确表达，而不是 0。
 */
export function wilsonInterval(
  passed: number,
  total: number,
  z = 1.96,
): { readonly low: number; readonly high: number } {
  if (total <= 0) return { low: 0, high: 1 };
  const p = passed / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
  // 夹紧到 [0,1]：浮点误差在 p=0 / p=1 时可能让边界偏出一个 ulp
  return {
    low: Math.max(0, Math.min(1, center - margin)),
    high: Math.max(0, Math.min(1, center + margin)),
  };
}

/**
 * 报告结构版本。
 *
 * 为什么要它：报告是**跨版本**消费的（基线可能是上个版本写的，读取方是今天这个版本）。
 * 靠「字段都在就没事」来判断，会在下次加必填字段时让所有老报告一起读不出来。
 *
 * 读侧口径（`reportSchemaVersion`）：**缺席按 1 处理**，不炸、也不假装它是新版。
 * v1 = 没有这个字段的历史报告；v2 = 加 `routeAccuracy` / `schemaVersion` 的这一版。
 */
export const EVAL_REPORT_SCHEMA_VERSION = 2;

/**
 * 读一份报告的结构版本。缺席 / 非正整数 ⇒ 1（老报告）。
 *
 * 单独一个函数而不是各处 `?? 1`：写三遍就有一条会写成 `?? 0`，
 * 而 0 会让「老报告」和「坏报告」变成同一个读数。
 */
export function reportSchemaVersion(raw: { schemaVersion?: unknown }): number {
  const v = raw.schemaVersion;
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 1;
}

/**
 * 路由准确率：只在**两边都有值**的用例上计算。
 *
 * 为什么不留空位补 0：把「这条没声明 route」算成「派错了」，会让一份混了单 agent
 * 用例的报告永远显示低准确率，而那个数字没有任何含义。
 *
 * 逐路由的分片与总分**同源**（都从 `routeSlices` 来）：两处各算一遍，迟早在
 * 「哪些用例算进来」上分叉，而那种分叉的症状是「总分说没变、分片说掉了」。
 */
function aggregateRoute(cases: readonly CaseResult[]): {
  routeAccuracy?: number;
  routeCases?: number;
  routeSlices?: readonly RouteSlice[];
} {
  const slices = routeSlices(cases);
  if (slices === undefined) return {};
  const total = slices.reduce((sum, s) => sum + s.cases, 0);
  const hit = slices.reduce((sum, s) => sum + s.hit, 0);
  return { routeAccuracy: total === 0 ? 0 : hit / total, routeCases: total, routeSlices: slices };
}

export function summarize(
  cases: readonly CaseResult[],
  assetFingerprint: string,
  agent: string,
  env: ReportEnv = {},
): EvalReport {
  const passed = cases.filter((c) => c.passed).length;
  const priced = cases.filter((c) => c.costUsd !== undefined);
  const modelFacts = aggregateModels(cases);
  const menuHashes = unionOrUnknown(cases, (c) => c.menuHash);
  const assemblyHashes = unionOrUnknown(cases, (c) => c.assemblyHash);
  const route = aggregateRoute(cases);
  const delegation = aggregateDelegation(cases);
  const promptVersions = unionOrUnknown(cases, (c) => c.promptVersions);

  // 采样口径：**全部用例一致**才算有共同分母，否则整体缺席（见 EvalReport.samples）
  const samples = uniformSamples(cases);
  const totalSamples = cases.reduce((sum, c) => sum + (c.samples ?? 1), 0);
  // 老报告没有 passedSamples：按 `passed ? 1 : 0` 回填，与 samples=1 完全等价
  const passedSamples = cases.reduce((sum, c) => sum + (c.passedSamples ?? (c.passed ? 1 : 0)), 0);
  const ci =
    samples !== undefined && samples > 1 && totalSamples > 0
      ? wilsonInterval(passedSamples, totalSamples)
      : undefined;

  return {
    schemaVersion: EVAL_REPORT_SCHEMA_VERSION,
    total: cases.length,
    passed,
    // 样本级微平均：samples=1 时与 `passed / total` 逐位相同，老口径不变
    passRate: totalSamples === 0 ? 0 : passedSamples / totalSamples,
    ...(samples === undefined ? {} : { samples }),
    ...(ci === undefined ? {} : { passRateLow: ci.low, passRateHigh: ci.high }),
    tokens: cases.reduce((sum, c) => sum + c.tokens, 0),
    costUsd: priced.reduce((sum, c) => sum + (c.costUsd ?? 0), 0),
    // 一条用例没定价就让整轮「成本不可比」—— 总和偏低会漏判成本回退
    costKnown: cases.length > 0 && priced.length === cases.length,
    cases,
    assetFingerprint,
    agent,
    // 条件展开而不是写 `model: env.model`：`exactOptionalPropertyTypes` 下
    // 「键存在但值为 undefined」与「键缺席」是两件事，而老报告里这两者要能区分
    ...(env.caseFingerprint !== undefined ? { caseFingerprint: env.caseFingerprint } : {}),
    ...(env.routeObservable !== undefined ? { routeObservable: env.routeObservable } : {}),
    // 只在真的跳过了才写：`skipped: 0` 会让「跑完了」与「跑了一部分」在 JSON 里
    // 长得一样，而 gate 读的正是这个字段
    ...(env.skipped !== undefined && env.skipped > 0 ? { skipped: env.skipped } : {}),
    // 原因跟着计数一起写，否则「判定已定」会被读成「预算耗尽」——
    // 两者给的是相反的建议（加预算 vs 换用例）
    ...(env.skipped !== undefined && env.skipped > 0 && env.skipReason !== undefined
      ? { skipReason: env.skipReason }
      : {}),
    ...(env.harnessVersion !== undefined ? { harnessVersion: env.harnessVersion } : {}),
    ...(env.finishedAt !== undefined ? { finishedAt: env.finishedAt } : {}),
    ...(env.model !== undefined ? { model: env.model } : {}),
    ...modelFacts,
    // 条件展开：`[]` 与缺席是两件事（「确认没挂工具」vs「不知道」），
    // 写成 `menuHashes: []` 会把两者压成同一个读数
    ...(menuHashes !== undefined ? { menuHashes } : {}),
    ...(assemblyHashes !== undefined ? { assemblyHashes } : {}),
    ...(promptVersions !== undefined ? { promptVersions } : {}),
    ...route,
    ...(delegation === undefined ? {} : { delegation }),
    skillHits: aggregateHits(cases),
    ...sliceField(cases),
    ...(env.judgeCalibration !== undefined ? { judgeCalibration: env.judgeCalibration } : {}),
  };
}

/**
 * 业务域分片 —— 把「一个总通过率」拆成「每个域一个」。
 *
 * 一个用例可以带多个标签，**每个标签都计入**（不是互斥分组）：一条「退款失败
 * 且需要道歉」的用例同时属于 `after-sales` 与 `tone`，把它强行归到某一个域会让
 * 另一个域看起来没有这条用例 —— 而它明明在测那个域。
 *
 * 分母是**用例数**而不是采样数：分片回答的是「这个域有几条用例不行」，用采样数
 * 加权会让「跑得多」变成「更重要」。整体 passRate 用样本级微平均是另一件事
 * （区间需要共同的伯努利分母），两者刻意不复用同一个口径。
 *
 * 排序：用例多的域在前（那是主要业务），同数按标签字典序 —— 不按通过率排，
 * 否则每次跑完顺序都在变，看板上的「物流又垫底了」这种记忆会失效。
 */
function sliceField(cases: readonly CaseResult[]): { slices?: readonly SliceResult[] } {
  const byTag = new Map<string, { total: number; passed: number }>();
  for (const c of cases) {
    for (const tag of c.tags ?? []) {
      const cur = byTag.get(tag) ?? { total: 0, passed: 0 };
      byTag.set(tag, { total: cur.total + 1, passed: cur.passed + (c.passed ? 1 : 0) });
    }
  }
  // 没有任何标签 ⇒ 字段缺席（「不知道」），不写 `[]`（那会被读成「分了组但都是空」）
  if (byTag.size === 0) return {};
  const slices = [...byTag.entries()]
    .map(([tag, v]) => ({ tag, total: v.total, passed: v.passed, passRate: v.passed / v.total }))
    .sort((a, b) => b.total - a.total || a.tag.localeCompare(b.tag));
  return { slices };
}

/**
 * 委派汇总 —— 只统计**报过读数**的用例。
 *
 * 「没报」与「报了 0 次」是两件事：远程 runner 与老报告都没有这组字段，把它们当 0
 * 会让「这一轮没有委派」与「这一轮看不到委派」在报告里长得一样 —— 而前者是结构
 * 决定，后者是观测缺失。
 */
function aggregateDelegation(
  cases: readonly CaseResult[],
): { calls: number; empty: number } | undefined {
  const known = cases.filter((c) => c.delegations !== undefined);
  if (known.length === 0) return undefined;
  return {
    calls: known.reduce((sum, c) => sum + (c.delegations ?? 0), 0),
    empty: known.reduce((sum, c) => sum + (c.emptyDelegations ?? 0), 0),
  };
}
