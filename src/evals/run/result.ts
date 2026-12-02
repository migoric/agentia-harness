/**
 * 把「跑成了 / 跑崩了」变成一条用例的读数 —— 从 `run-one.ts` 拆出（单定义 200 行守卫）。
 *
 * 两条路径**刻意写在同一处**：它们必须给出同一个形状的 `CaseResult`，否则门比较的
 * 就不是同一个东西。此前它们分别是 70 行与 65 行的两个对象字面量，中间隔着 80 行
 * 重试逻辑 —— 想确认「两条路径是否都记了 `models`」得上下翻三屏，而漏一个字段的症状
 * 是「这一批报告里模型未知」，看起来像上游没报。
 *
 * 三态纪律在这里最密集：`effects` / `models` / `toolCalls` / `emptyHanded` 全部
 * 条件展开。`toolCalls: undefined` 与「没有这个键」在 JSON 里一样，但在内存里不一样
 * （看板 API 读的是内存对象）—— 前者会让「没读数」和「读数是 0」长得一样。
 */

import type { RunSummary } from '@migor/agentia';
import { runSummary } from '@migor/agentia';
import type { CaseRunner } from '../../run/case-runner.js';
import { menuFacts } from '../../run/probe/menu-read.js';
import { modelUsage } from '../../run/probe/model-read.js';
import type { RunOutcome } from '../../run/runner.js';
import { costOf } from '../../run/trace/cost.js';
import { mergeTraces } from '../../run/trace/trace-merge.js';
import type { JudgeRecord } from '../judge/judge.js';
import { judgeOnce } from '../judge/judge.js';
import type { CaseResult, EvalCase } from '../types.js';
import type { AttemptResult } from './attempt.js';
import { check, effectReadings } from './check.js';
import type { OneShotOptions } from './run-one.js';
import { struggleField } from './struggle.js';

/** 崩了（超时 / 抛出 / 重试用尽）：读数能保多少保多少，一个字都不许丢 */
export function resultOfThrew(
  c: EvalCase,
  runner: CaseRunner,
  plannedTurns: number | undefined,
  a: AttemptResult,
): CaseResult {
  const { partial, lastError, timedOut } = a;
  // 装配/客户端层的异常也要变成「这条用例失败」，而不是让整轮崩掉
  //
  // 多轮用例在这里最容易失真：`Promise.race` 一输，整段 `runTurns` 的结果就没了。
  // 但已经跑完的那几轮真花过 token —— 所以先合并它们，报告才能说清「崩在第几轮、
  // 前面花了多少」，而不是把成本一律记成 0（成本未知不等于免费）。
  const spent = partial.length === 0 ? undefined : mergeTraces(partial.map((p) => p.trace));
  const tokens =
    spent === undefined
      ? 0
      : spent.totalUsage.inputTokens +
        spent.totalUsage.outputTokens +
        spent.totalUsage.cacheReadTokens +
        spent.totalUsage.cacheCreationTokens;
  const failedTurn =
    plannedTurns === undefined ? undefined : Math.min(partial.length + 1, plannedTurns);
  const done = partial.length === 0 ? '' : `（前 ${partial.length} 轮已完成，${tokens} token）`;
  // 前几轮真跑过，模型事实就得留下：把「降级到 B 才崩」记成「什么都没跑」，
  // 会让这一轮的模型集合与降级次数凭空消失，而报告是可比性判断的唯一依据
  const mu = spent === undefined ? undefined : modelUsage(spent);
  // 前几轮真跑过，菜单与资产版本也得留下：这一条虽然崩了，它的菜单仍是「本轮用过什么」
  // 的证据；漏掉它会让整批变成「至少一条没记 ⇒ 不知道」，而这批本来是可以确认的
  const mf = spent === undefined ? {} : menuFacts(spent);
  // 行为摘要同理：前几轮的 trace 里压缩/工具/上下文读数仍是真账，崩了不等于没发生
  const bs = spent === undefined ? undefined : runSummary(spent);
  const tc = toolCallsOf(partial[partial.length - 1], bs);
  // 崩了也要记读数：世界在那之前可能已经被改过一半，而「改到哪一步」正是排障要看的东西
  const world = runner.snapshotWorld?.();
  return {
    name: c.name,
    task: c.task,
    split: c.split,
    ...(c.phase === undefined ? {} : { phase: c.phase }),
    ...(c.tags === undefined ? {} : { tags: c.tags }),
    ...(c.memoryKeys === undefined || c.memoryKeys.length === 0
      ? {}
      : { memoryKeys: c.memoryKeys }),
    passed: false,
    failures: [
      `${timedOut ? '用例超时' : 'run 抛出'}${failedTurn === undefined ? '' : `（第 ${failedTurn} 轮）`}${done}: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    ],
    tokens,
    costUsd: spent === undefined ? undefined : costOf(spent),
    iterations: partial.reduce((sum, p) => sum + p.iterations, 0),
    durationMs: partial.reduce((sum, p) => sum + p.durationMs, 0),
    stopReason: timedOut ? 'timeout' : 'threw',
    excerpt: '',
    ...(c.expect.effects === undefined ? {} : { effects: effectReadings(c, world) }),
    skills: [],
    subagents: [],
    ...(mu === undefined ? {} : { models: mu.models, fallbackUsed: mu.fallbacks }),
    ...mf,
    ...assemblyField(runner),
    // 行为摘要四读数（iterations 已在上面用 partial 求和）—— 无 trace 则整体缺席
    ...(bs === undefined
      ? {}
      : {
          peakContextTokens: bs.peakContextTokens,
          compactions: bs.compactions,
          ...(tc === undefined ? {} : { toolCalls: tc }),
        }),
    ...(spent === undefined ? {} : struggleField(spent)),
    ...(plannedTurns === undefined ? {} : { turns: plannedTurns }),
    ...(failedTurn === undefined ? {} : { failedTurn }),
    // 期望路由随结果落盘（见 `CaseResult.expectRoute`）：基线报告可能是上一版用例写的，
    // 那时 `route` 已不在手里，只有报告自己能把它带回来
    ...(c.route === undefined ? {} : { expectRoute: c.route }),
    // 崩之前跑完的那几轮已经承接过了；拿最后一轮的承接者当这条用例的实际路由。
    // 一轮都没跑完（首轮就抛）时恒缺席 —— 那时确实不知道派给了谁
    ...(spent === undefined ? {} : { routedTo: partial[partial.length - 1]?.agent }),
  };
}

/** 跑完了：判官 → 断言 → 读数。判官只能加失败，不能把失败的救回来 */
export async function resultOfOutcome(
  c: EvalCase,
  runner: CaseRunner,
  out: RunOutcome,
  opts: OneShotOptions,
  timedOut: boolean,
): Promise<CaseResult> {
  // 世界快照必须在**这条用例刚跑完时**取：runner 是复用的，下一次 run 会重置它。
  // 远程 runner 没这个能力 → `undefined`，由 check 把「验不了」报成失败
  const world = runner.snapshotWorld?.();
  const failures = check(c, out, world);
  if (timedOut) failures.unshift(`用例超时（${opts.timeoutMs}ms）`);
  // 判官在规则式判定之后跑，**从不**把失败的用例救回来（只做否决）：一条断言没过的
  // 用例，话术再好也不该通过 —— 那是把「说得好」当成「做对了」
  const judged = await judgeMaybe(c, out.text, opts);
  if (judged?.gate === true) {
    failures.push(...judgeFailures(judged, c.judgeMin ?? 1));
  }
  const bs = runSummary(out.trace);
  const tc = toolCallsOf(out, bs);
  return {
    name: c.name,
    task: c.task,
    split: c.split,
    ...(c.phase === undefined ? {} : { phase: c.phase }),
    ...(c.tags === undefined ? {} : { tags: c.tags }),
    ...(c.memoryKeys === undefined || c.memoryKeys.length === 0
      ? {}
      : { memoryKeys: c.memoryKeys }),
    passed: failures.length === 0,
    failures,
    tokens: out.tokens,
    costUsd: out.costUsd,
    iterations: out.iterations,
    // 行为摘要四读数（iterations 就是上面那个）—— 归因从 1 维扩到 4 维
    peakContextTokens: bs.peakContextTokens,
    compactions: bs.compactions,
    // 条件展开而不是 `toolCalls: undefined`：字段在、值为 undefined 时，`'toolCalls' in c`
    // 仍是 true —— 报告 JSON 会丢掉它，但内存里的比较（看板 API、测试）会看到这个键，
    // 于是「没读数」和「读数是 0」在看板上长得一样。缺席就真的缺席
    ...(tc === undefined ? {} : { toolCalls: tc }),
    // 挣扎信号：断言过了也可能很费劲（见 evals/struggle.ts）
    ...struggleField(out.trace),
    durationMs: out.durationMs,
    stopReason: out.stopReason,
    excerpt: out.text.slice(0, 400),
    ...(c.expect.effects === undefined ? {} : { effects: effectReadings(c, world) }),
    ...(judged === undefined ? {} : { judge: judged }),
    traceId: out.trace.traceId,
    skills: out.skills,
    subagents: out.subagents,
    ...(out.delegations === undefined
      ? {}
      : {
          delegations: out.delegations,
          emptyDelegations: out.emptyDelegations ?? 0,
          delegationDepth: out.delegationDepth ?? 0,
          ...(out.emptyHanded === undefined ? {} : { emptyHanded: out.emptyHanded }),
        }),
    ...(c.route === undefined ? {} : { expectRoute: c.route }),
    // 实际路由：只在 runner 明确报出承接者时才写（见 `RunOutcome.agent`）。
    // 崩在半路的那条也写 —— 路由发生在第一轮之前，崩了不等于没派给人；
    // 漏掉它会让「派错了人，然后崩了」在报告里长成「没派」，两种病治法不同。
    ...(out.agent === undefined ? {} : { routedTo: out.agent }),
    // 条件展开：外部构造的 outcome 可能没这两个字段（见 `RunOutcome.models`），
    // 写 `[]` 会让「没记」与「一个回合都没跑」在报告里长成一样
    ...(out.models === undefined ? {} : { models: out.models, fallbackUsed: out.fallbacks ?? 0 }),
    // 菜单签名与资产版本：与模型集合同属「这一条到底被测了什么」的证据
    ...menuFacts(out.trace),
    ...assemblyField(runner),
    ...(out.turns === undefined ? {} : { turns: out.turns }),
    ...(out.failedTurn === undefined ? {} : { failedTurn: out.failedTurn }),
  };
}

/**
 * 工具调用次数：远程只要表过态就以它为准，本地才从 trace 数。
 *
 * 为什么不能一律用 `runSummary(trace)`：远程那份 trace 是合成的（只有 traceId 与
 * totalUsage，没有 spans、没有事件），在上面数恒定得 0。于是「这一侧算不出来」被印成
 * 「一次都没调」—— 而报告里那个数字是要被人拿去判断「agent 有没有真的动手」的。
 *
 * 远程表的是 `undefined`（老服务没报）时不回退到 trace：回退过去只会拿到同一个假 0。
 * 宁可缺这个读数（报告里不显示），也不给一个看起来合法的错数。
 */
function toolCallsOf(out: RunOutcome | undefined, bs: RunSummary | undefined): number | undefined {
  if (out?.behavior !== undefined) return out.behavior.toolCalls;
  return bs?.toolCalls;
}

/**
 * 装配签名（含委派层）。
 *
 * 与 trace 上的 `tools.menuHash` 并列而不是替换它：那个回答「模型这一刻看到的是
 * 什么」，这个回答「我们装配出了什么」。改子 agent 的菜单只动后者 —— 而 L2 门槛
 * 要判的正是后者。
 */
function assemblyField(runner: CaseRunner): { assemblyHash?: string } {
  const a = runner.assembly;
  return a === undefined ? {} : { assemblyHash: a.hash };
}

/**
 * 有清单、也开了判官，才去打分。
 *
 * 判的是**最终文本**：多轮用例只看到最后一轮的回答 —— 判官读不到过程（那是 trace 的
 * 事，而清单问的是「话说得对不对」）。这条限制写在文档里，不在这里假装解决了。
 */
async function judgeMaybe(
  c: EvalCase,
  text: string,
  opts: OneShotOptions,
): Promise<JudgeRecord | undefined> {
  if (c.judgeRubric === undefined || opts.judge === undefined) return undefined;
  return judgeOnce({
    client: opts.judge.client,
    model: opts.judge.model,
    rubric: c.judgeRubric,
    min: c.judgeMin ?? 1,
    gate: c.judgeGate === true,
    task: c.task,
    text,
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
  });
}

/**
 * 判官参与的用例：它**只能**加失败，不能减。
 *
 * 「判官没跑成」也算失败 —— 否则格式错误的判官等于这条用例免检，而那正是最该被
 * 拦下的一类静默放过。
 */
function judgeFailures(r: JudgeRecord, min: number): string[] {
  if (r.error !== undefined) {
    return [`判官没有给出结论（${r.error}）：这条用例的判定依赖它，不能当作通过`];
  }
  if (!r.failed) return [];
  const miss = r.misses.length === 0 ? '' : `；不合格项：${r.misses.join(' / ')}`;
  return [`判官判定不合格：${r.yes}/${r.total} 条满足，门槛 ${min}${miss}`];
}
