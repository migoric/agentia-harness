/**
 * 「跑一次，失败了再来」—— 从 `run-one.ts` 拆出（单定义 200 行守卫）。
 *
 * 这里是**重试的语义**所在，也是这个仓最容易出静默错的地方之一：重试时要重置什么
 * （记忆、世界种子）、超时后已经跑完的轮次怎么保住、什么时候**不该**重试（断言失败、
 * 被取消）。这些判断与「结果怎么被写成 `CaseResult`」是两件事，混在一个函数里时
 * 两者互相掩护 —— 读的人以为重试逻辑管着记录，其实记录那一半在下面 80 行之后。
 *
 * 拆出来之后两者的边界是可以一句话说清的：
 * - 这里回答「跑成了没有、跑崩在哪、已跑完的几轮是什么」；
 * - `result.ts` 回答「这些事实怎么变成一条用例的读数」。
 */

import { InMemoryMemoryStore } from '@migor/agentia';
import type { CaseRunner } from '../../run/case-runner.js';
import type { RunOutcome } from '../../run/runner.js';
import { combineAbort } from '../../util/abort.js';
import type { EvalCase } from '../types.js';
import type { OneShotOptions } from './run-one.js';

export interface AttemptResult {
  /** 成功跑完的那一次；`undefined` = 所有尝试都没成 */
  readonly out: RunOutcome | undefined;
  readonly lastError: unknown;
  readonly timedOut: boolean;
  /** **最后一次尝试**里跑完的轮次（多轮用例崩在中途时，这几轮真花过钱） */
  readonly partial: readonly RunOutcome[];
}

export async function runAttempts(
  runner: CaseRunner,
  c: EvalCase,
  opts: OneShotOptions,
): Promise<AttemptResult> {
  const retries = Math.max(0, opts.retries ?? 0);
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

  return { out, lastError, timedOut, partial };
}

/** 没有 `runTurns` 的 runner（远程）遇到多轮用例时必须炸，不能只跑第一轮 */
function missingRunTurns(): Promise<never> {
  return Promise.reject(
    new Error('这个 runner 不支持多轮用例（`<!-- turn -->` 分隔的），不能只跑第一轮'),
  );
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
