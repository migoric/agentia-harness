import type { ModelClient } from '@migor/agentia';
import type { CaseRunner } from '../../run/case-runner.js';
import type { CaseResult, EvalCase } from '../types.js';
import { runAttempts } from './attempt.js';
import { resultOfOutcome, resultOfThrew } from './result.js';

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
 *
 * 实现分在两处，因为它们是两种不同的推理（2026-12-02 拆，单定义 200 行守卫）：
 * `attempt.ts` 管「重试与中止」（重试时要重置什么、什么时候不该重试），
 * `result.ts` 管「事实怎么变成读数」（成功与崩掉两条路径必须给出同一个形状）。
 * 留在这里的只有**接线**：跑一次，然后按结果选一条路。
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

export async function runOne(
  runner: CaseRunner,
  c: EvalCase,
  opts: OneShotOptions,
): Promise<CaseResult> {
  const plannedTurns = turnsOf(c);
  const attempt = await runAttempts(runner, c, opts);
  // 两条路都要给出完整的 `CaseResult`：崩掉的那条少记一个字段，症状会是「这一批
  // 报告的模型/成本未知」，而它看起来像上游没报（见 `result.ts` 的头注）
  return attempt.out === undefined
    ? resultOfThrew(c, runner, plannedTurns, attempt)
    : resultOfOutcome(c, runner, attempt.out, opts, attempt.timedOut);
}

/** 计划轮数（单轮用例返回 undefined，报告里就不出现这个字段） */
function turnsOf(c: EvalCase): number | undefined {
  const extra = c.followUps?.length ?? 0;
  return extra === 0 ? undefined : extra + 1;
}
