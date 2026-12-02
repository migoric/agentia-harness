/**
 * 花钱之前的四道筛 —— 从 `loop.ts` 搬出来（单函数 200 行守卫）。
 *
 * 四道筛的顺序是**成本决定的**，不是风格决定的：
 *
 * 1. **授权边界在第一条**。被 `rsi.protect` 保护的目标本来就不许改，连「能不能验」
 *    都不必问（`protect.ts`）。理由要进记录 —— 否则事后只看到「这轮少了一条提案」，
 *    分不清「模型没提」与「提了被拦」。
 * 2. **目标过滤**。远端只能改有文件映射的目标（`target-filter.ts`）；不先拒，代价是
 *    整轮验证的钱，而理由在提案那一刻就已经知道了。
 * 3. **简化轮筛**。变胖的提案一条都不跑评测，而简化轮恰好是最缺钱的那一轮。
 * 4. **消融排队**。机械提案、不走模型，规则与上限在 `ablate.ts`。
 *
 * 四道筛全都只产出「留下谁 + 拒了谁、为什么」，不含任何评测 —— 这也正是它们能被
 * 单独搬走的原因：搬走之前它们夹在编排里，读者每隔三行就撞上一次 `await verify`。
 */

import type { EvalReport } from '../../evals/types.js';
import type { CycleOptions } from '../options.js';
import { partitionProtected } from '../propose/protect.js';
import { partitionForShrink, type ShrinkState } from '../propose/shrink.js';
import { filterTargets } from '../propose/target-filter.js';
import type { ManifestFacts } from '../record/manifest.js';
import type { Proposal } from '../types.js';
import { type AblateQueue, ablateQueue } from '../verify/ablate.js';

/** 被拒的提案与理由 —— 轮次记录里 `rejected` 的元素 */
export type Rejection = { proposal: Proposal; reason: string };

export interface PlanGatesInput {
  readonly opts: Pick<CycleOptions, 'config' | 'assets' | 'allowedTargets'>;
  /**
   * 提案池。**会被原地追加**消融提案 —— 记录里要能看见「试过整份退役」，
   * 而消融提案是机械生成的，提完案那一刻还不存在。
   */
  readonly proposals: Proposal[];
  readonly shrink: ShrinkState;
  readonly minReduction: number;
  /** 整份基线：消融按「这条技能被多少用例调用过」排序，读的是全量而不是 train */
  readonly baseline: EvalReport;
  readonly facts: ManifestFacts;
  /** 简化轮不做消融：那一轮只许删与缩，而整份退役是另一种改动 */
  readonly ablateOn: boolean;
  readonly maxAblate: number;
}

export interface PlanGatesResult {
  /** 通过四道筛、值得花钱验证的提案（还没按 `maxVerify` 截断） */
  readonly candidates: readonly Proposal[];
  /** 消融队列（`verify` 已进提案池；`skipped` 与上限之外的要进记录） */
  readonly ablating: AblateQueue;
  readonly rejected: Rejection[];
}

export function planGates(input: PlanGatesInput): PlanGatesResult {
  const { opts, shrink, minReduction } = input;
  const rejected: Rejection[] = [];

  const guarded = partitionProtected(opts.config, opts.assets, input.proposals);
  rejected.push(...guarded.blocked);

  const filtered = filterTargets(guarded.allowed, opts.allowedTargets);
  rejected.push(...filtered.rejected);

  const { allowed: candidates, blocked } = partitionForShrink(
    filtered.stageable,
    shrink,
    minReduction,
  );
  rejected.push(...blocked);

  // 排队规则（按调用次数排序 / 上限 / 目标过滤）都在 `ablate.ts` —— 这里只收结果
  const ablating: AblateQueue = input.ablateOn
    ? ablateQueue(input.baseline, opts.assets, {
        maxAblate: input.maxAblate,
        facts: input.facts,
        ...(opts.allowedTargets !== undefined ? { allowedTargets: opts.allowedTargets } : {}),
      })
    : { verify: [], skipped: 0, rejected: [] };
  rejected.push(...ablating.rejected);
  // 原地追加：消融提案同样要进 `proposals`，否则记录里只有"拒了 N 条"而没有"试了哪几条"
  input.proposals.push(...ablating.verify);

  return { candidates, ablating, rejected };
}
