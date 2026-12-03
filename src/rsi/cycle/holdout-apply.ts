/**
 * 留出集这一关的**接线与合并**（`loop.ts` 的 400 行守卫把它挤了出来）。
 *
 * 判据与三条失败分支都在 `verify/holdout-stage.ts`；这里只做三件编排层才看得见的事：
 *
 * 1. 赢家要被换成带 `holdout` 读数的那一份；
 * 2. `verified` 里同一条提案也得跟着换 —— 否则报告里「验证通过」与「留出集没通过」
 *    会同时出现，而那两条读数来自同一个提案的不同版本；
 * 3. **没验成**的那一轮要在 `verified` 里留下结构化标记（`holdoutSkipped`）：批次用完 /
 *    预算不够 / 验证崩了都不是「对补丁的判定」，可它们在记录里与「验过、答案是拒绝」
 *    长得一模一样 —— 而判重（`prior-attempts.ts`）正是按「验过」来搬结论的；
 * 4. 过关之后**再判一次**「值得采纳吗」：train 侧的判据进赢家前已经过了，走到这一步
 *    只可能新失败在留出集上。
 *
 * 为什么不返回新的 `verified` 数组：那个数组是这一轮的唯一一份，返回副本意味着
 * 调用方要记得替换（漏一处就是报告自相矛盾）。原地更新 + 一次返回值，只有一条路径。
 */

import type { EvalReport } from '../../evals/types.js';
import type { CycleOptions } from '../options.js';
import type { CycleReport, Proposal, VerifyOutcome } from '../types.js';
import { runHoldoutStage } from '../verify/holdout-stage.js';

export interface ApplyHoldoutInput {
  readonly opts: CycleOptions;
  readonly cycleId: string;
  readonly winner: VerifyOutcome;
  /** 整份留出集基线（批次收窄在 `runHoldoutStage` 内部做） */
  readonly baseline: EvalReport;
  /** 这一轮的验证结果，原地把同一条提案换成带留出集读数的那份 */
  readonly verified: VerifyOutcome[];
  readonly spending: {
    exceeded(): boolean;
    describe(): string;
    charge(usd: number | undefined, known: boolean, tokens?: number): Promise<void>;
  };
  /** 「值得采纳吗」的判据（编排层持有 modes / shrink / minReduction） */
  readonly whyReject: (o: VerifyOutcome, p: Proposal) => string | undefined;
}

export interface ApplyHoldoutResult {
  /** 最终赢家；`undefined` = 被留出集或「不值得采纳」否掉 */
  readonly winner: VerifyOutcome | undefined;
  readonly batch: CycleReport['holdoutBatch'];
  readonly rejection?: { readonly proposal: Proposal; readonly reason: string } | undefined;
  readonly budgetStopped: boolean;
}

export async function applyHoldout(input: ApplyHoldoutInput): Promise<ApplyHoldoutResult> {
  const staged = await runHoldoutStage({
    opts: input.opts,
    cycleId: input.cycleId,
    winner: input.winner,
    baseline: input.baseline,
    budgetExceeded: input.spending.exceeded(),
    describeBudget: () => input.spending.describe(),
    charge: (usd, known, tokens) => input.spending.charge(usd, known, tokens),
  });

  const winner = staged.winner;
  if (staged.skipped !== undefined) {
    // 没验成 ⇒ 只留标记，不改结论：这一轮本来就什么都不采纳
    const id = input.winner.proposal.id;
    const i = input.verified.findIndex((v) => v.proposal.id === id);
    const cur = input.verified[i];
    if (cur !== undefined) input.verified[i] = { ...cur, holdoutSkipped: staged.skipped };
  }
  if (winner !== undefined) {
    const id = winner.proposal.id;
    const i = input.verified.findIndex((v) => v.proposal.id === id);
    if (i >= 0) input.verified[i] = winner;
    // 走到这一步只可能新失败在留出集上；`whyNotWorthAccepting` 的理由已带
    // 「留出集未通过」前缀，直接用、不再叠一层
    const why = input.whyReject(winner, winner.proposal);
    if (why !== undefined) {
      return {
        winner: undefined,
        batch: staged.batch,
        rejection: { proposal: winner.proposal, reason: why },
        budgetStopped: staged.budgetStopped,
      };
    }
  }
  return {
    winner,
    batch: staged.batch,
    ...(staged.rejection !== undefined ? { rejection: staged.rejection } : {}),
    budgetStopped: staged.budgetStopped,
  };
}
