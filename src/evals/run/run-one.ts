import { InMemoryMemoryStore, type ModelClient, type RunSummary, runSummary } from '@migor/agentia';
import type { CaseRunner } from '../../run/case-runner.js';
import { costOf } from '../../run/trace/cost.js';
import { menuFacts } from '../../run/probe/menu-read.js';
import { modelUsage } from '../../run/probe/model-read.js';
import type { RunOutcome } from '../../run/runner.js';
import { mergeTraces } from '../../run/trace/trace-merge.js';
import { combineAbort } from '../../util/abort.js';
import { type JudgeRecord, judgeOnce } from '../judge/judge.js';
import type { CaseResult, EvalCase } from '../types.js';
import { check, effectReadings } from './check.js';
import { struggleField } from './struggle.js';

/**
 * 跑**一条**用例 —— 评测的执行单元。
 *
 * 与 `run.ts`（编排整轮）分开的理由是变化原因不同：
 *
 * - `run.ts` 关心「用例集怎么排、并发多少、报告怎么汇总」；
 * - 这里关心「一次运行怎么被超时/重试/多轮/成本折算处理成一个 `CaseResult`」。
 *
 * 这一半是最容易出静默错的地方（超时后已花的 token 要不要记、重试的边界在哪、
 * 多轮中途崩在第几轮），所以它单独一个文件、单独被读。
 *
 * 三条刻意的纪律：
 *
 * 1. **失败即记，不中断**。一条用例挂了不代表后面的没意义 —— RSI 要的是完整的
 *    失败分布，而不是「第一条就停」。
 * 2. **只有「跑崩了」才重试**。断言不通过是**结果**，重试它就等于用采样次数掩盖
 *    问题 —— 那样 RSI 会学到「多试几次就过了」，而不是「这条提示词要改」。
 * 3. **超时/取消时已花的成本要留住**。`Promise.race` 输掉之后整段结果就没了，
 *    但前面几轮真花过 token；把成本记成 0 会让「成本未知」与「免费」混为一谈。
 */
export interface OneShotOptions {
  /** 注入模型客户端（测试与重放用）；不传走真实模型 */
  readonly client?: ModelClient | undefined;
  /** 单条用例超时（毫秒）。超时按失败记，不中断整轮 */
  readonly timeoutMs?: number | undefined;
  /** 只对「run 抛出」或 `stopReason=error` 重试的次数（缺省 0） */
  readonly retries?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  /** 判官（`--judge`）。给了才会去打分；缺席时 `judge` 清单只被记录为「没跑」 */
  readonly judge?: JudgeExec | undefined;
}

/** 判官的执行上下文：客户端与模型由整轮共享（校准与打分必须是同一个端点） */
export interface JudgeExec {
  readonly client: ModelClient;
  readonly model: string;
}

/** 没有 `runTurns` 的 runner（远程）遇到多轮用例时必须炸，不能只跑第一轮 */
function missingRunTurns(): Promise<never> {
  return Promise.reject(
    new Error('这个 runner 不支持多轮用例（`<!-- turn -->` 分隔的），不能只跑第一轮'),
  );
}

export async function runOne(
  runner: CaseRunner,
  c: EvalCase,
  opts: OneShotOptions,
): Promise<CaseResult> {
  const retries = Math.max(0, opts.retries ?? 0);
  const plannedTurns = turnsOf(c);
  let out: RunOutcome | undefined;
  let lastError: unknown;
  let timedOut = false;
  /** 本次尝试里已经跑完的轮次（只有多轮才非空）—— 超时/异常时靠它保住这笔账 */
  let partial: RunOutcome[] = [];

  for (let attempt = 0; attempt <= retries; attempt++) {
    // 每次尝试一个**新的**数组，并且回调只闭包它：上一轮超时后 `work` 仍可能跑完并
    // 触发回调，若回调捕获的是外层的 `partial`，那几轮会被算进下一次尝试的账单
    const collected: RunOutcome[] = [];
    partial = collected;
    const gate = combineAbort(opts.signal, opts.timeoutMs);
    try {
      // 记忆**每个尝试各造一个**：上一次尝试写到黑板上的键若留下来，重试就不是
      // 「同样条件再来一次」，而是「带着上次的残留再跑」—— 那会让重试看起来像运气，
      // 而重试的语义必须和首跑一致，否则 `--retries` 会静默改变被测对象。
      //
      // 种子也要每次重放：它是**起点**，不是「首跑额外给的一次性便宜」。只种第一次的话，
      // 第 2 次采样是在第 1 次写过的记忆上跑的 —— 那正是「同一条用例两次跑结果不同」
      // 被错误归因成模型抖动的来源之一。
      const memory =
        c.memoryKeys === undefined || c.memoryKeys.length === 0
          ? undefined
          : { store: seededStore(c.memorySeed), keys: c.memoryKeys };
      const runOpts = {
        ...(opts.client !== undefined ? { client: opts.client } : {}),
        ...(gate.signal !== undefined ? { signal: gate.signal } : {}),
        ...(memory !== undefined ? { memory } : {}),
        // 桩世界的初始状态也是「这条用例的条件」：每次尝试都从同一个起点开始，
        // 与记忆键的分发同一个理由（见上面那段注释）
        ...(c.seed === undefined ? {} : { worldSeed: c.seed }),
        onTurn: (o: RunOutcome) => collected.push(o),
      };
      // 单轮走 `run`（与线上同一条路），多轮才接会话。分支放在这里而不是 Runner 内部：
      // 「这条用例是几轮」是评测数据本身的性质，不是运行时的开关。
      const work =
        c.followUps === undefined || c.followUps.length === 0
          ? runner.run(c.task, runOpts)
          : // 保留方法调用形态（不把 runTurns 摘出来再调，那样 this 会丢）
            runner.runTurns === undefined
            ? missingRunTurns()
            : runner.runTurns([c.task, ...c.followUps], runOpts);
      // race 输掉之后 work 仍可能 reject（abort 常常正好让下游抛）—— 挂个空 catch，
      // 否则会变成 unhandled rejection 把进程带崩
      work.catch(() => undefined);
      out = await Promise.race([work, gate.expired]);
      timedOut = gate.timedOut();
      // 「跑崩了」在 agentia 里不一定表现为抛异常 —— 模型/客户端层的错会被收成
      // `stopReason: 'error'`（带结构化 error）。那才是最该重试的一类。
      //
      // 刻意**不看** `error.retryable`：那是引擎内部自动重试的语义，它已经用过了
      // （引擎自己重试过才把 run 收成 error）。这里的 `--retries` 是「外面再给一次
      // 机会」，语义不同，混用会让「用户要求的重试」被上游一个字段静默取消。
      if (out.stopReason === 'error' && attempt < retries) {
        lastError = out.error;
        out = undefined;
        continue;
      }
      break;
    } catch (e) {
      lastError = e;
      timedOut = gate.timedOut();
      // 超时或被取消时重试没有意义（只会再等一轮同样长的时间），直接收工
      if (timedOut || gate.signal?.aborted === true) break;
    } finally {
      gate.dispose();
    }
  }

  if (out === undefined) {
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

/** 计划轮数（单轮用例返回 undefined，报告里就不出现这个字段） */
function turnsOf(c: EvalCase): number | undefined {
  const extra = c.followUps?.length ?? 0;
  return extra === 0 ? undefined : extra + 1;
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

/**
 * 建一个带起始内容的记忆 store。
 *
 * `save` 而不是「包装一个只读 map」：被测 agent 自己也会往记忆里写（`memory.save`），
 * 而验收常常要断言「它有没有记住这次投诉」。只读种子会让那类断言直接抛错。
 *
 * 种子的值原样写进去，不做解析 —— 它与 `seed`（工具桩世界）不是一套口径：那边是
 * `path=value` 文本（世界值只有标量），这边是任意 JSON（记忆天然是结构化的）。
 */
export function seededStore(
  seed: Readonly<Record<string, unknown>> | undefined,
): InMemoryMemoryStore {
  const store = new InMemoryMemoryStore();
  if (seed !== undefined && Object.keys(seed).length > 0) store.save(seed);
  return store;
}
