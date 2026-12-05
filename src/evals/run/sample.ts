import type { CaseRunner } from '../../run/case-runner.js';
import type { CaseResult, EvalCase } from '../types.js';
import { isBrokenStopReason } from './broken.js';
import { type OneShotOptions, runOne } from './run-one.js';

/**
 * 同一条用例**重复采样** N 次，聚成一个 `CaseResult`。
 *
 * 为什么单独一层而不是塞进 `runOne`：两者回答的不是同一个问题。
 * - `runOne` 管「一次运行怎么被超时/重试/多轮/成本处理成一个结果」；
 * - 这里管「N 个结果怎么变成一个读数」。
 *
 * `repeat === 1` 时**原样返回** `runOne` 的结果，一个字段都不加。这不是优化，是
 * 契约：默认路径必须与没有这个特性时逐字节相同 —— 否则「加了个可选功能」会让每一份
 * 历史报告、每一个测试快照都失去可比性。
 */

/**
 * 聚合口径（逐条都有理由，改之前先读一遍）：
 *
 * 1. **`passed` 按过半**（`passedSamples * 2 >= samples`），不是「全过」。
 *    温度不为 0 时要求次次通过，等于把长尾当退步 —— RSI 会拒掉所有正常改动，
 *    然后学到「别动」。判退步的活交给区间（见 `gate`），不给这个布尔加戏。
 * 2. **成本/token 求和**，不是取平均：这 N 次是真花掉的钱，报告要能对得上账。
 *    取平均会让「跑 3 次花了 3 倍钱」从报告里消失，而预算门读的正是这个数。
 * 3. **`durationMs` 求和**：它是这 N 次真实占用的时间。想知道单次多久，除一下即可；
 *    取平均会让「这条用例拖慢了整轮」变得看不出来。
 * 4. **证据字段取「代表样本」**：有失败就取第一条失败的（诊断要看坏的），
 *    全过则取最后一条。`traceId` / `excerpt` / `stopReason` 都是单值字段，
 *    塞不下 N 份，而它们的用途是「回查这一次」，不是「概括 N 次」。
 * 5. **失败原因带计数**（`正文缺少 "X"（2/3 次）`）：一条只偶尔失败的用例与一条
 *    次次失败的用例，修法完全不同，而只写原因会把两者压成一样。
 * 6. **环境事实（`models` / `menuHash` / `promptVersions`）要求 N 次全一致**，
 *    不一致就整体缺席。它们的作用是「这批样本可比吗」，不一致时给一个并集等于
 *    让调用方以为可比 —— 那是假的「知道」，比「不知道」贵。
 * 7. **崩掉的次数单独记**（`brokenSamples`）。`passedSamples` 只说得清「过了几次」，
 *    说不出剩下的那些是**答错了**还是**机器没跑成** —— 而这两者的处置相反：一个改
 *    提示词，一个修端点。判据只有一份（`broken.ts`），这里只计数。
 */
export async function runSampled(
  runner: CaseRunner,
  c: EvalCase,
  opts: OneShotOptions,
  repeat: number,
): Promise<CaseResult> {
  if (repeat <= 1) return runOne(runner, c, opts);

  const samples: CaseResult[] = [];
  for (let i = 0; i < repeat; i++) {
    // 串行：同一条件的重复测量不该互相争抢资源。并发留给 `--concurrency`（用例级），
    // 两者的乘积会是 `concurrency × repeat`，那才是用户显式要求的并行度。
    //
    // 每次都不传 `signal` 之外的任何状态：`runOne` 内部每次尝试各造一份记忆，
    // 这里不再额外干预 —— 干预一次，「重复采样」就变成了「带残留的重复采样」。
    samples.push(await runOne(runner, c, opts));
  }
  return aggregateSamples(c, samples);
}

/** 把 N 份样本聚成一份。导出是为了单测能直接造样本，不必真跑模型。 */
export function aggregateSamples(c: EvalCase, samples: readonly CaseResult[]): CaseResult {
  const n = samples.length;
  if (n === 0) throw new Error('aggregateSamples 至少要一份样本');
  if (n === 1) {
    const only = samples[0];
    if (only === undefined) throw new Error('unreachable');
    return only;
  }

  const passedSamples = samples.filter((s) => s.passed).length;
  const passed = passedSamples * 2 >= n;
  // 崩掉的采样数单列一个字段 —— `passedSamples` 说不清「没通过」是模型答错还是机器
  // 没跑成。口径在 `broken.ts`（唯一判据），这里只做计数。
  const brokenSamples = samples.filter((s) => isBrokenStopReason(s.stopReason)).length;
  // 代表样本：失败优先（诊断要看坏的那次），全过则看最后一次
  const rep = samples.find((s) => !s.passed) ?? (samples[n - 1] as CaseResult);

  return {
    name: c.name,
    task: c.task,
    split: c.split,
    ...(c.phase === undefined ? {} : { phase: c.phase }),
    // 标签与记忆键是**用例的属性**，不是运行结果：采样几次都该是一个值。
    // 此前漏传这两个字段的后果是 --repeat > 1 时报告里分片凭空消失（`slices` 变空）、
    // 看板看不出这条带记忆跑过 —— 而「报告少了一个字段」不会报错，只会让人以为
    // 这批用例没打标签。
    ...(c.tags === undefined ? {} : { tags: c.tags }),
    ...(c.memoryKeys === undefined || c.memoryKeys.length === 0
      ? {}
      : { memoryKeys: c.memoryKeys }),
    passed,
    samples: n,
    passedSamples,
    brokenSamples,
    failures: mergeFailures(samples, n),
    tokens: samples.reduce((sum, s) => sum + s.tokens, 0),
    // 一边有读数一边没有 ⇒ 整条「成本未知」。求和时把缺席当 0 会让「3 次里 1 次没定价」
    // 变成「便宜了」，而成本门读的正是这个和
    costUsd: samples.every((s) => s.costUsd !== undefined)
      ? samples.reduce((sum, s) => sum + (s.costUsd ?? 0), 0)
      : undefined,
    iterations: samples.reduce((sum, s) => sum + s.iterations, 0),
    durationMs: samples.reduce((sum, s) => sum + s.durationMs, 0),
    ...behaviorFields(samples),
    stopReason: rep.stopReason,
    excerpt: rep.excerpt,
    ...(rep.traceId === undefined ? {} : { traceId: rep.traceId }),
    // 技能的并集是安全的：它回答「这条用例碰过什么」，多一次采样多碰到一个技能
    // 仍是事实。与环境事实（下面那几个）不是一类 —— 那些要求「全都一样」才有意义
    skills: union(samples.map((s) => s.skills)),
    subagents: union(samples.map((s) => s.subagents)),
    // 委派读数按**求和**（次数是可加的），深度取最大（「最深委派了几层」）。
    // 空手名单走并集：一次采样里空手过的子 agent 就是「这条用例空手过的」，
    // 另一轮它用了工具也不改变「它曾经空手」这个事实
    ...delegationFields(samples),
    ...(c.route === undefined ? {} : { expectRoute: c.route }),
    ...routeField(samples),
    ...consistentModels(samples),
    ...consistentScalar(samples, (s) => s.menuHash, 'menuHash'),
    ...consistentScalar(samples, (s) => s.assemblyHash, 'assemblyHash'),
    ...consistentScalar(samples, (s) => s.promptVersions, 'promptVersions'),
    ...(rep.turns === undefined ? {} : { turns: rep.turns }),
    ...(rep.failedTurn === undefined ? {} : { failedTurn: rep.failedTurn }),
    // 副作用读数与 `traceId` / `excerpt` 同一条口径：取代表样本。它回答的是
    // 「回查这一次」——失败样本的世界状态正是要修的那个现场，而全过时 N 份必然一致
    ...(rep.effects === undefined ? {} : { effects: rep.effects }),
    ...judgeField(samples),
  };
}

/** 采样聚合里的委派四字段：次数求和、深度取最大、空手并集（缺席仍缺席） */
function delegationFields(
  samples: readonly CaseResult[],
): Pick<CaseResult, 'delegations' | 'emptyDelegations' | 'delegationDepth' | 'emptyHanded'> {
  if (!samples.some((s) => s.delegations !== undefined)) return {};
  return {
    delegations: samples.reduce((sum, s) => sum + (s.delegations ?? 0), 0),
    emptyDelegations: samples.reduce((sum, s) => sum + (s.emptyDelegations ?? 0), 0),
    delegationDepth: Math.max(0, ...samples.map((s) => s.delegationDepth ?? 0)),
    emptyHanded: union(samples.map((s) => s.emptyHanded ?? [])),
  };
}

/**
 * 失败原因去重并附计数，按「出现次数降序 + 原文序」排。
 *
 * 排序固定是必须的：报告会被逐字节比对（`observe` 的 diff、测试的深比较），
 * 而 `Set` 的迭代顺序取决于插入顺序 —— 采样顺序一换，报告就"变了"。
 */
function mergeFailures(samples: readonly CaseResult[], n: number): string[] {
  const counts = new Map<string, number>();
  for (const s of samples) {
    // 同一次采样里重复的同一句失败只算一次（`check` 可能对多个字段报同一句）
    for (const f of new Set(s.failures)) counts.set(f, (counts.get(f) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([f, k]) => (k === n ? f : `${f}（${k}/${n} 次）`));
}

/**
 * 行为摘要三读数（`peakContextTokens` / `compactions` / `toolCalls`）在采样下的聚合。
 *
 * 此前这三个字段在 `--repeat > 1` 时**整体消失**：`aggregateSamples` 只搬了
 * `iterations`，其余三项一句都没提。后果是「多采样几次做稳定性判断」这个用法恰好
 * 让归因的输入维度少一半，而报告不会报错 —— 只是那几个字段不见了。
 *
 * 口径按各自语义，不一律求和：
 * - `toolCalls` / `compactions` 是**真发生的事**，N 次采样就是 N 次 ⇒ 求和；
 * - `peakContextTokens` 是**峰值**，求和没有意义 ⇒ 取最大。
 *
 * 缺席纪律同 `costUsd`：**任一份没读数就整体缺席**。把缺席当 0 相加会得到
 * 「3 次里 1 次没报 ⇒ 调用更少了」，而这几项正是拿去看「是不是真的动手了」的。
 */
function behaviorFields(
  samples: readonly CaseResult[],
): Pick<CaseResult, 'peakContextTokens' | 'compactions' | 'toolCalls'> | Record<string, never> {
  const peaks = samples.map((s) => s.peakContextTokens);
  const tools = samples.map((s) => s.toolCalls);
  const comps = samples.map((s) => s.compactions);
  const peakContextTokens = maxIfAll(peaks);
  const toolCalls = sumIfAll(tools);
  const compactions = sumIfAll(comps);
  return {
    ...(peakContextTokens === undefined ? {} : { peakContextTokens }),
    ...(compactions === undefined ? {} : { compactions }),
    ...(toolCalls === undefined ? {} : { toolCalls }),
  };
}

/** 全部有读数才求和；任一份缺席就整体缺席（当 0 相加会得到「变少了」） */
function sumIfAll(xs: readonly (number | undefined)[]): number | undefined {
  let sum = 0;
  for (const x of xs) {
    if (x === undefined) return undefined;
    sum += x;
  }
  return xs.length === 0 ? undefined : sum;
}

/** 峰值取最大，其余口径同上 */
function maxIfAll(xs: readonly (number | undefined)[]): number | undefined {
  let max: number | undefined;
  for (const x of xs) {
    if (x === undefined) return undefined;
    max = max === undefined ? x : Math.max(max, x);
  }
  return max;
}

/** 并集，保持首次出现序（报告 diff 要稳定） */ function union(
  lists: readonly (readonly string[])[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const l of lists) {
    for (const x of l) {
      if (seen.has(x)) continue;
      seen.add(x);
      out.push(x);
    }
  }
  return out;
}

/**
 * 环境事实：N 次采样必须**全部一致**才写出来，否则整体缺席。
 *
 * 不一致时返回空对象（字段缺席），而不是 `[]`：`[]` 是「确认一个都没有」，
 * 缺席才是「不知道」。把不一致读成任何一个具体值，都会让 `sameModel` /
 * `sameCaseSet` 这类判据得出假结论。
 */
function consistentModels(
  samples: readonly CaseResult[],
): Pick<CaseResult, 'models' | 'fallbackUsed'> | Record<string, never> {
  const first = samples[0]?.models;
  if (first === undefined) return {};
  if (!samples.every((s) => sameList(s.models, first))) return {};
  // 集合一致 ⇒ 降级次数可以求和：它是计数，不是事实
  return {
    models: first,
    fallbackUsed: samples.reduce((sum, s) => sum + (s.fallbackUsed ?? 0), 0),
  };
}

function consistentScalar<K extends 'menuHash' | 'assemblyHash' | 'promptVersions'>(
  samples: readonly CaseResult[],
  pick: (s: CaseResult) => string | undefined,
  key: K,
): Partial<Record<K, string>> {
  const first = samples[0] === undefined ? undefined : pick(samples[0]);
  if (first === undefined) return {};
  if (!samples.every((s) => pick(s) === first)) return {};
  return { [key]: first } as Partial<Record<K, string>>;
}

function sameList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * 路由读数：N 次采样**全部一致**才写「确定值」，不一致时写多数派并记下分歧数。
 *
 * 此前这里取的是代表样本（`rep.routedTo`），而 `rep` 是**失败样本优先**的那份 ——
 * 在 `--repeat 3` 下，一条用例 2/3 派对了，写进报告的却是「派错的那次」，于是
 * 路由准确率看起来从 100% 掉到 0%，`routeDropNote` 直接否决整条提案。通过率那一侧
 * 早就按样本聚合过，路由这一侧没有 —— 同一个「抖动当判决」的错误，只出现在这一处。
 *
 * 三条口径：
 * - 全部一致 ⇒ 写该值，不带 `routeDisagreement`（0 与「字段缺席」在报告里同义，
 *   少写一个键让老报告的读法不变）；
 * - 不一致 ⇒ 写**多数派**（平票按字典序，保证同一批样本聚两次得到同一份报告），
 *   并记 `routeDisagreement` = 少数派样本数；
 * - 有样本没报路由 ⇒ 整体缺席。这时候「多数派」是把不完整读成完整，而路由缺席的
 *   语义是「这条不在分母里」（见 `routeSlices`），不是「派给了默认 agent」。
 */
function routeField(
  samples: readonly CaseResult[],
): Pick<CaseResult, 'routedTo' | 'routeDisagreement'> | Record<string, never> {
  const seen: string[] = [];
  for (const s of samples) {
    if (s.routedTo === undefined) return {};
    seen.push(s.routedTo);
  }
  const first = seen[0];
  if (first === undefined) return {};
  if (seen.every((v) => v === first)) return { routedTo: first };

  const counts = new Map<string, number>();
  for (const v of seen) counts.set(v, (counts.get(v) ?? 0) + 1);
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const top = ranked[0];
  if (top === undefined) return {};
  return { routedTo: top[0], routeDisagreement: seen.length - top[1] };
}

/**
 * 判官读数取**最差**的那份样本，与其它字段的「代表样本」刻意不同。
 *
 * 判官是**否决器**：N 次采样里如果有一次它说「不合格」，那条用例就该被人看一眼。
 * 取平均值会把「3 次里 1 次说不合格」平滑成 0.93 分 —— 一个看起来还行的数字，
 * 而它掩盖的正是我们要找的那种不稳定。判官自己没跑成时优先显示那条（`error` 比
 * 任何分数都更需要人看）。
 */
function judgeField(
  samples: readonly CaseResult[],
): Pick<CaseResult, 'judge'> | Record<string, never> {
  const judged = samples
    .map((s) => s.judge)
    .filter((j): j is NonNullable<typeof j> => j !== undefined);
  if (judged.length === 0) return {};
  const withError = judged.find((j) => j.error !== undefined);
  if (withError !== undefined) return { judge: withError };
  const worst = judged.reduce((a, b) => (b.score < a.score ? b : a));
  return { judge: worst };
}
