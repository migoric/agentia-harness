/**
 * 把这一轮的散件拼成记录体 —— 从 `loop.ts` 拆出（400 行守卫）。
 *
 * 这里刻意只有一个函数、没有逻辑：它是**字段清单**，而字段清单应该能一眼读完。
 * 留在编排里时，这段夹在「采纳决策」和「return」之间，读的人容易以为它还做了什么判断
 * —— 它没有。真正决定每个值的那几处（`spending.snapshot` / `pendings` / `ablating`）
 * 仍然在 `loop.ts`，在这里只是被摆进同一个对象。
 *
 * 三态口径在这里集中体现（缺席 / 空 / 有值），因为「缺席」是这份记录里最常见的语义
 * 陷阱：`pending: []` 与没有 `pending` 字段是两件事，前者说明「有人写过待批又被清掉了」，
 * 而那种状态在实现里根本不会出现 —— 所以缺席才是真相。
 */

import type { EvalReport } from '../../evals/types.js';
import type { CycleBudget, FailureMode, Proposal, VerifyOutcome } from '../types.js';
import type { PendingEntry } from './apply-winner.js';
import type { CycleBody } from './cycle-sink.js';

export interface CycleParts {
  readonly modes: readonly FailureMode[];
  /** 不是资产缺陷的那一半（见 `CycleReport.engineering`）；空数组 = 这一轮没有 */
  readonly engineering?: readonly FailureMode[] | undefined;
  readonly proposals: readonly Proposal[];
  readonly verified: readonly VerifyOutcome[];
  readonly accepted: readonly Proposal[];
  readonly rejected: readonly { proposal: Proposal; reason: string }[];
  readonly baseline: EvalReport | undefined;
  readonly dryRun: boolean;
  readonly costUsd: number;
  readonly costKnown: boolean;
  /** 预算闸的结论（`spending.snapshot(...)` 的原样输出） */
  readonly budget: CycleBudget | undefined;
  /** 缺席 = 没走到提案那一步（基线就收工），与「提了但没历史可参考」不是一回事 */
  readonly historyConsulted?: number | undefined;
  readonly successesConsulted?: number | undefined;
  readonly shrink: NonNullable<CycleBody['shrink']>;
  readonly holdoutBatch?: CycleBody['holdoutBatch'];
  readonly alternate?: CycleBody['alternate'];
  /** 待批队列；空数组不出现在记录里 —— 那一轮的真相就是「没有待批」 */
  readonly pending?: readonly PendingEntry[] | undefined;
  /** 缺席 = 没开消融；`{ proposed: 0 }` = 开了但没有可消融的技能 */
  readonly ablate?: NonNullable<CycleBody['ablate']> | undefined;
  /** 候选搜索读数（`--search`）；缺席 = 没开（first-acceptable 老行为） */
  readonly search?: CycleBody['search'];
}

export function cycleBody(parts: CycleParts): CycleBody {
  return {
    modes: parts.modes,
    ...(parts.engineering === undefined || parts.engineering.length === 0
      ? {}
      : { engineering: parts.engineering }),
    proposals: parts.proposals,
    verified: parts.verified,
    accepted: parts.accepted,
    rejected: parts.rejected,
    baseline: parts.baseline,
    dryRun: parts.dryRun,
    costUsd: parts.costUsd,
    costKnown: parts.costKnown,
    budget: parts.budget,
    ...(parts.historyConsulted === undefined ? {} : { historyConsulted: parts.historyConsulted }),
    ...(parts.successesConsulted === undefined
      ? {}
      : { successesConsulted: parts.successesConsulted }),
    shrink: parts.shrink,
    ...(parts.holdoutBatch === undefined ? {} : { holdoutBatch: parts.holdoutBatch }),
    ...(parts.alternate === undefined ? {} : { alternate: parts.alternate }),
    ...(parts.pending === undefined || parts.pending.length === 0
      ? {}
      : { pending: parts.pending }),
    ...(parts.ablate === undefined ? {} : { ablate: parts.ablate }),
    ...(parts.search === undefined ? {} : { search: parts.search }),
  };
}
