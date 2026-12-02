/**
 * 「定赢家」—— 留出集这一关 + 落盘决定 —— 从 `loop.ts` 搬出来（单函数 200 行守卫）。
 *
 * 两段之所以放一起：它们共享同一个前提「已经有一个赢家」，而且**顺序不可交换**。
 * 留出集只跑在赢家身上（跑一次，不跑每一条候选），它可能把赢家否掉；落盘决定则要看
 * 留出集之后还剩不剩赢家 —— 反过来先落盘，留出集就没东西可拒了。
 *
 * 三态口径在这一段最要紧：`holdoutBatch` 缺席 = 这个工程没配留出集（或没走到那一步），
 * `winner` 被否而 `holdoutBatch` 有值 = 配了、跑了、没过。两者在报告里必须能分开。
 */

import type { EvalReport } from '../../evals/types.js';
import type { Spender } from '../budget/spender.js';
import type { CycleOptions } from '../options.js';
import type { Proposal, VerifyOutcome } from '../types.js';
import { applyWinner, type PendingEntry } from './apply-winner.js';
import type { CycleBody } from './cycle-sink.js';
import { applyHoldout } from './holdout-apply.js';
import type { Rejection } from './plan-gates.js';

export interface DecideWinnerInput {
  readonly opts: CycleOptions;
  readonly cycleId: string;
  /** 验候选之后剩下的赢家（可能是 `undefined`） */
  readonly winner: VerifyOutcome | undefined;
  /** 整份留出集基线；`undefined` = 这个工程没配留出集 */
  readonly holdoutBaseline: EvalReport | undefined;
  /**
   * 这一轮的验证结果。**会被原地更新**：留出集过关之后，同一条提案要换成带
   * `holdout` 读数的那一份 —— 否则报告里「验证通过」与「留出集没通过」会同时出现，
   * 而两条读数来自同一个提案的不同版本。
   */
  readonly verified: VerifyOutcome[];
  readonly spending: Spender;
  readonly whyReject: (o: VerifyOutcome, p: Proposal) => string | undefined;
  readonly dryRun: boolean;
  /** 简化轮的说明；有值就追加到采纳理由后面（否则 journal 里只写「无变化」） */
  readonly shrinkNote: string | undefined;
}

export interface DecideWinnerResult {
  /** 留出集与「值得采纳吗」之后的最终赢家 */
  readonly winner: VerifyOutcome | undefined;
  readonly holdoutBatch: CycleBody['holdoutBatch'];
  readonly accepted: readonly Proposal[];
  /** 待批队列（`--require-approval`）；空数组 = 没有待批 */
  readonly pendings: readonly PendingEntry[];
  readonly rejected: readonly Rejection[];
  readonly budgetStopped: boolean;
}

export async function decideWinner(input: DecideWinnerInput): Promise<DecideWinnerResult> {
  let winner = input.winner;
  let budgetStopped = false;
  const rejected: Rejection[] = [];
  const accepted: Proposal[] = [];
  const pendings: PendingEntry[] = [];

  // 留出集只在赢家身上跑一次（判据与三条失败分支在 `holdout-stage.ts`，接线与
  // 「换个读数之后还值得采纳吗」在 `holdout-apply.ts`）
  let holdoutBatch: CycleBody['holdoutBatch'];
  if (winner !== undefined && input.holdoutBaseline !== undefined) {
    const staged = await applyHoldout({
      opts: input.opts,
      cycleId: input.cycleId,
      winner,
      baseline: input.holdoutBaseline,
      verified: input.verified,
      spending: input.spending,
      whyReject: input.whyReject,
    });
    if (staged.budgetStopped) budgetStopped = true;
    if (staged.rejection !== undefined) rejected.push(staged.rejection);
    holdoutBatch = staged.batch;
    winner = staged.winner;
  }

  if (winner !== undefined) {
    // 三种结局各自的理由见 `apply-winner.ts`：这段只把结果折进记录的三个数组，
    // 不再在这里重述一遍「什么时候该等人批」
    const applied = await applyWinner({
      opts: input.opts,
      winner,
      dryRun: input.dryRun,
      ...(input.shrinkNote !== undefined ? { shrinkNote: input.shrinkNote } : {}),
    });
    if (applied.kind === 'accepted') accepted.push(winner.proposal);
    else if (applied.kind === 'pending') pendings.push(applied.entry);
    else rejected.push({ proposal: winner.proposal, reason: applied.reason });
  }

  return { winner, holdoutBatch, accepted, pendings, rejected, budgetStopped };
}
