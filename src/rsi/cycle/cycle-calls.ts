/**
 * 编排层对三个「花钱阶段」的调用形状 —— 从 `loop.ts` 搬出来（2026-11-28）。
 *
 * 理由只有一个：那个文件编排了五步、还要写清每步的失败语义，顶在 400 行守卫上；
 * 而这三段只是「把 CycleOptions 里的选项原样转交给提案器 / 验证器」的管道，
 * 不参与编排、不含任何判定。搬走零风险：调用处少十几行展开，语义一字不变。
 *
 * 这里**不许**出现判据：拒绝 / 采纳 / 预算停机的决定都在 `loop.ts` 与它们各自的
 * 模块里。本文件被 `loop.ts` 独占，别处不该 import（它是编排的私有管道）。
 */

import { pickTuning } from '../../evals/run/run.js';
import type { EvalReport } from '../../evals/types.js';
import type { CycleOptions } from '../options.js';
import { proposeAlternate } from '../propose/alternate.js';
import type { ProposeResult } from '../propose/propose.js';
import type { AudienceOf } from '../propose/propose-prompt.js';
import type { SuccessEntry } from '../propose/successes.js';
import type { ManifestFacts } from '../record/manifest.js';
import type { FailureMode, LessonEntry, Proposal, VerifyOutcome } from '../types.js';
import { verifyProposal } from '../verify/verify.js';

export interface ProposeArgs {
  readonly modes: readonly FailureMode[];
  readonly lessons: readonly LessonEntry[];
  /** 这个工程里成立过的改动（A3）—— 按目标筛在提案器里做（只有它知道改哪个资产） */
  readonly successes: readonly SuccessEntry[];
  readonly audience: AudienceOf;
  /** 简化轮指令；缺席 = 不是简化轮 */
  readonly shrink: { readonly reason: string; readonly minReduction: number } | undefined;
  readonly manifestFacts: ManifestFacts;
}

/**
 * 提案。零失败模式（只剩消融可做）时**不调模型**：没有可修的东西，那次调用
 * 买不到任何提案 —— 返回一份零成本、已知账的空结果，预算闸照常走。
 */
export async function proposeFrom(
  opts: Pick<
    CycleOptions,
    'config' | 'assets' | 'agent' | 'client' | 'signal' | 'proposer' | 'knobLevel'
  >,
  args: ProposeArgs,
): Promise<ProposeResult> {
  if (args.modes.length === 0) return { proposals: [], cost: { usd: 0, known: true } };
  const { modes, lessons, successes, audience, shrink, manifestFacts } = args;
  return opts.proposer.propose({
    modes,
    assets: opts.assets,
    config: opts.config,
    ...(opts.client !== undefined ? { client: opts.client } : {}),
    ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    history: lessons,
    successes,
    audience,
    manifestFacts,
    // 只说"请简化"不够 —— 必须给出目标字数（`renderShrink`），否则模型交出的
    // 是措辞层面的微调，长度几乎不变，然后被配额判据一条条拒掉
    ...(shrink !== undefined ? { shrink } : {}),
    ...(opts.knobLevel !== undefined && opts.knobLevel > 0 ? { knobLevel: opts.knobLevel } : {}),
  });
}

/** 验证一条候选。`only` = 只跑 train 用例（归因与候选排序都只准看 train） */
export function verifyWith(
  opts: CycleOptions,
  baseline: EvalReport,
  proposal: Proposal,
  only: readonly string[],
  /**
   * 预算的逐条中断点。由 `loop.ts` 现造（它手里才有 `Spender`），不走
   * `CycleOptions`：那个接口描述的是「调用方想让它怎么跑」，而这个函数是
   * 「跑到一半还该不该继续」—— 它是编排内部的判断，不是用户的选项。
   */
  shouldContinue?: () => boolean,
): Promise<VerifyOutcome> {
  return verifyProposal({
    config: opts.config,
    assets: opts.assets,
    baseline,
    proposal,
    ...(opts.stage !== undefined ? { stage: opts.stage } : {}),
    ...(opts.runner !== undefined ? { runner: opts.runner } : {}),
    ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
    ...(opts.client !== undefined ? { client: opts.client } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    ...(opts.gateOptions !== undefined ? { gateOptions: opts.gateOptions } : {}),
    ...(shouldContinue !== undefined ? { shouldContinue } : {}),
    ...pickTuning(opts),
    // 候选验证的目标只有「采纳 / 不采纳」，所以这里可以早停：一条注定被拒的提案
    // 不必跑满整个 train 集才知道结论。**其它调用方不传**（`regress` 要完整读数）
    earlyStop: true,
    only,
  });
}

/** 备用目标 —— 决策（换谁、还能不能换）都在 `alternate.ts`，这里只转交选项 */
export function alternateFrom(
  opts: CycleOptions,
  args: {
    readonly modes: ProposeArgs['modes'];
    readonly lessons: readonly LessonEntry[];
    readonly successes: readonly SuccessEntry[];
    readonly audience: AudienceOf;
    readonly avoided: readonly string[];
    readonly manifestFacts: ManifestFacts;
  },
) {
  return proposeAlternate({
    modes: args.modes,
    history: args.lessons,
    successes: args.successes,
    audience: args.audience,
    avoided: args.avoided,
    manifestFacts: args.manifestFacts,
    assets: opts.assets,
    config: opts.config,
    proposer: opts.proposer,
    ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
    ...(opts.client !== undefined ? { client: opts.client } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    ...(opts.knobLevel !== undefined ? { knobLevel: opts.knobLevel } : {}),
    ...(opts.allowedTargets !== undefined ? { allowedTargets: opts.allowedTargets } : {}),
  });
}
