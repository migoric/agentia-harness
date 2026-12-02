/**
 * 赢家的**落盘决定**：直接采纳、写一条待批、还是拒掉。
 *
 * 从 `loop.ts` 拆出来（400 行守卫），但它本来也该独立：这是「门通过之后」的唯一一段
 * 写入策略，而三种结果对应三种**不同的人的动作**——
 *
 * - 落盘：本轮结束，下一轮基线会在新资产上跑；
 * - 待批：什么都不会变，等人敲 `rsi accept --pending <id>`；
 * - 拒掉：连待批都不该写（目标找不到源文件时写进去，只会留一条永远应用不了的记录）。
 *
 * 把这段留在编排里，读者要在同一屏里同时看「怎么排序候选」与「怎么处理写入失败」，
 * 而这两件事的风险完全不同：前者影响这一轮的收益，后者影响磁盘上有什么。
 */

import { readFileSync } from 'node:fs';
import { acceptProposal } from '../accept/accept.js';
import { acceptLevelOf, writeApproval } from '../accept/approval.js';
import type { CycleOptions } from '../options.js';
import { DEFAULT_APPROVAL_LEVEL, type KnobLevel } from '../propose/knobs.js';
import { fileOfTarget } from '../propose/protect.js';
import type { VerifyOutcome } from '../types.js';

/** 待批条目 —— 轮次记录里 `pending` 的元素，也是 `--pending <id>` 的入参 */
export interface PendingEntry {
  readonly id: string;
  readonly target: string;
  readonly level: KnobLevel;
}

export type ApplyWinnerResult =
  | { readonly kind: 'accepted' }
  | { readonly kind: 'pending'; readonly entry: PendingEntry }
  | { readonly kind: 'rejected'; readonly reason: string };

export interface ApplyWinnerInput {
  /** 与 `runCycle` 同一份选项：阈值、资产集、远端推送口都在里面 */
  readonly opts: CycleOptions;
  readonly winner: VerifyOutcome;
  readonly dryRun: boolean;
  /** 简化轮的说明 —— 有值就追加到采纳理由后面（否则 journal 里只写「无变化」） */
  readonly shrinkNote?: string | undefined;
}

export async function applyWinner(input: ApplyWinnerInput): Promise<ApplyWinnerResult> {
  const { opts, winner } = input;
  // dry-run 只验证：连待批都不写 —— 它的语义是「看一眼会怎样」，不是「先排队」。
  // 排队了就会有人去批，而那一轮的依据（当次基线）在他批的时候已经过期了
  if (input.dryRun) return { kind: 'accepted' };

  const level = acceptLevelOf(winner.proposal.patch);
  const threshold = opts.requireApprovalLevel ?? DEFAULT_APPROVAL_LEVEL;
  if (level >= threshold) {
    const file = fileOfTarget(opts.assets, winner.proposal.patch.target);
    if (file === undefined) {
      // 找不到源文件说明资产集与目标对不上（装配错）。落到这里宁可记成拒绝，
      // 也不要写一条「批准了但应用不了」的记录 —— 那种记录会一直躺在审批队列里
      return {
        kind: 'rejected',
        reason: `目标 ${winner.proposal.patch.target} 在资产集里找不到源文件，无法写入待批队列`,
      };
    }
    // 存的是**批准那一刻**的文件正文指纹：应用前要拿它比对，因为人可能批准的是
    // 「昨天的正文」，而中间另一轮已经改过它
    const rec = writeApproval(opts.config, {
      proposal: winner.proposal,
      level,
      reason: winner.gate.reason,
      file,
      fileText: readFileSync(file, 'utf8'),
    });
    return { kind: 'pending', entry: { id: rec.id, target: rec.target, level: rec.level } };
  }

  const { assets: after } = acceptProposal(
    opts.config,
    opts.assets,
    winner,
    input.shrinkNote === undefined ? {} : { reasonSuffix: input.shrinkNote },
  );
  await opts.onAcceptedAssets?.(after);
  return { kind: 'accepted' };
}
