/**
 * 「验候选」—— 逐个过预算闸、回归门、变好判据，外加备用目标 —— 从 `loop.ts` 搬出来
 * （单函数 200 行守卫）。
 *
 * 这一段原本是 `runCycle` 中间的一个 63 行闭包加三个循环，夹在「四道筛」与「留出集」
 * 之间。它该独立，理由不是长度而是**判定密度**：`consider` 一处就压着五道互不相同的
 * 拒绝理由（保护、预算、单变量、验证失败、门/变好判据），每一道的失败语义都不一样。
 * 与它相邻的「怎么排序候选」风险完全不同 —— 前者决定磁盘上有什么，后者只影响这一轮
 * 的收益。
 *
 * 一条刻意写死、也刻意复核过的规则：**一轮最多采纳一个提案**。理由是可归因性，不是
 * 保守：同时采纳三个改动，评测从 70% 涨到 85%，没人知道是哪一个起的作用；下一轮再坏
 * 回去时也无法定位。单变量是唯一能让「采纳记录」变成可信知识的做法 —— 而可信知识正是
 * RSI 唯一有价值的产出。
 */

import type { EvalReport } from '../../evals/types.js';
import type { Spender } from '../budget/spender.js';
import type { CycleOptions } from '../options.js';
import type { AudienceOf } from '../propose/propose-prompt.js';
import { protectedReason } from '../propose/protect.js';
import type { ShrinkState } from '../propose/shrink.js';
import type { SuccessEntry } from '../propose/successes.js';
import type { ManifestFacts } from '../record/manifest.js';
import type { FailureMode, LessonEntry, Proposal, VerifyOutcome } from '../types.js';
import type { AblateQueue } from '../verify/ablate.js';
import { alternateFrom, verifyWith } from './cycle-calls.js';
import type { CycleBody } from './cycle-sink.js';
import type { Rejection } from './plan-gates.js';
import {
  duplicateOf,
  duplicateReason,
  type PriorAttempt,
  type PriorAttempts,
  patchKey,
} from './prior-attempts.js';

/** 「没有任何用例变好」的原话 —— 简化轮在这句上换成简化轮的说法 */
const NOT_BETTER = '没有任何用例变好（仅"没变差"，不值得改动资产）';

export interface VerifyCandidatesInput {
  readonly opts: CycleOptions;
  /** train 视图基线（归因与候选排序都只准看 train） */
  readonly baseline: EvalReport;
  /** 只跑这些用例 —— 同样是 train */
  readonly trainCases: readonly string[];
  readonly spending: Spender;
  readonly modes: readonly FailureMode[];
  readonly lessons: readonly LessonEntry[];
  readonly successes: readonly SuccessEntry[];
  readonly audience: AudienceOf;
  readonly manifestFacts: ManifestFacts;
  readonly shrink: ShrinkState;
  /** 「值得采纳吗」的判据（编排层持有 modes / shrink / minReduction） */
  readonly whyReject: (o: VerifyOutcome, p: Proposal) => string | undefined;
  /** 提案池：备用目标会**原地追加**进去，记录里要能看见它 */
  readonly proposals: Proposal[];
  readonly candidates: readonly Proposal[];
  readonly ablating: AblateQueue;
  readonly maxVerify: number;
  /**
   * 同一份资产上**已经验过**的补丁（见 `prior-attempts.ts`）。
   *
   * 缺席 = 不查（旧行为）。有值时逐字相同的提案直接判掉，不花验证的钱 —— 一轮只验
   * 一个提案，把那个额度花在已知答案上，等于这一轮什么都没试。
   */
  readonly prior?: PriorAttempts | undefined;
  /**
   * 候选搜索（`--search <n>`）：给了就**不因第一条通过而停**，通过的候选都收进
   * `viable`，由调用方（`candidate-search.ts`）按 Pareto 选赢家；不给 = 老行为
   * （first-acceptable，`winner` 在第一条通过时定下，其余候选连验证都不跑）。
   */
  readonly search?: number | undefined;
}

export interface VerifyCandidatesResult {
  readonly proposals: readonly Proposal[];
  readonly verified: readonly VerifyOutcome[];
  readonly rejected: readonly Rejection[];
  /**
   * 本轮赢家；`undefined` = 一条都没通过（或都被拒）。开了搜索时这里恒为
   * `undefined` —— 赢家由 `runCandidateSearch` 在合并与 Pareto 之后选。
   */
  readonly winner: VerifyOutcome | undefined;
  /** 过门且过「值得采纳」的候选（搜索模式才有内容；老行为下为空数组） */
  readonly viable: readonly VerifyOutcome[];
  /** 走到半路预算用完 —— 记录里要能看见「不是没提案，是没钱了」 */
  readonly budgetStopped: boolean;
  /** 备用目标那次换人的事实（换谁、避开了谁、换上了谁） */
  readonly alternate: CycleBody['alternate'];
}

/**
 * 把候选分成「可以验」与「已经知道答案」两堆。
 *
 * 单独导出是为了能直接测「已知答案不占 `maxVerify` 名额」这条规则：它长在
 * `verifyCandidates` 的普通循环里，端到端测需要同时凑出两个失败模式与一段历史，
 * 而这条规则失效的症状（这一轮零验证）恰恰是最难从日志里看出来的那种。
 */
export function splitKnown(
  candidates: readonly Proposal[],
  prior: PriorAttempts | undefined,
  baseline: EvalReport,
): {
  readonly fresh: readonly Proposal[];
  readonly known: readonly { readonly proposal: Proposal; readonly attempt: PriorAttempt }[];
} {
  const fresh: Proposal[] = [];
  const known: { proposal: Proposal; attempt: PriorAttempt }[] = [];
  for (const proposal of candidates) {
    const attempt = duplicateOf(prior, proposal, baseline);
    if (attempt === undefined) fresh.push(proposal);
    else known.push({ proposal, attempt });
  }
  return { fresh, known };
}

/**
 * 验候选。**不做落盘决定**：赢家只记在内存里，因为留出集还没跑 —— 落了就没法拒了。
 */
export async function verifyCandidates(
  input: VerifyCandidatesInput,
): Promise<VerifyCandidatesResult> {
  const { opts, baseline, trainCases, spending, shrink, whyReject, proposals } = input;
  const verified: VerifyOutcome[] = [];
  const rejected: Rejection[] = [];
  const viable: VerifyOutcome[] = [];
  let winner: VerifyOutcome | undefined;
  let budgetStopped = false;
  /** 本轮已经排上队的补丁 —— 两个失败模式可能落到同一份正文上（同一句话治两种病） */
  const queued = new Set<string>();

  /**
   * 验一个提案；通过就记成赢家。
   *
   * 抽成闭包是为了**备用目标能走同一套判定**（它也要过预算闸、回归门、变好判据），
   * 而不是在下面再抄一份 —— 抄一份的代价是两处判定迟早不一致，而不一致的那一侧
   * 通常少一道闸。
   */
  const consider = async (proposal: Proposal): Promise<void> => {
    // 备用目标与消融提案都从这条路走：保护判定必须在**每个**入口生效 ——
    // 只在最初那份提案列表上筛，等于给「换一个目标再试一次」留了后门
    const protectWhy = protectedReason(opts.config, opts.assets, proposal.patch.target);
    if (protectWhy !== undefined) {
      rejected.push({ proposal, reason: protectWhy });
      return;
    }
    // 两次去重都排在花钱之前，理由各不相同：
    // - 跨轮：同一份资产上逐字相同的补丁，上一次的结论就是这一次的结论（同资产、同用例、
    //   同模型，差异只剩采样噪声）。重验一遍买到的是噪声，代价是这一轮唯一的验证额度。
    // - 轮内：两个失败模式落到同一份正文上（「同一句话治两种病」是常见的提案形状），
    //   验第二份等于把同一份补丁验两遍。
    const dup = duplicateOf(input.prior, proposal, baseline);
    if (dup !== undefined) {
      rejected.push({ proposal, reason: duplicateReason(dup) });
      return;
    }
    const key = patchKey(proposal.patch);
    if (queued.has(key)) {
      rejected.push({
        proposal,
        reason: '本轮另一条候选与它逐字相同（不同失败模式落在了同一份正文上），不重复验',
      });
      return;
    }
    queued.add(key);
    if (spending.exceeded()) {
      budgetStopped = true;
      rejected.push({
        proposal,
        reason: `预算已用完（${spending.describe()}），本次不验证`,
      });
      return;
    }
    if (winner !== undefined) {
      rejected.push({ proposal, reason: '本轮已选定另一个提案（单变量原则），本次不验证' });
      return;
    }
    let outcome: VerifyOutcome;
    try {
      outcome = await verifyWith(
        opts,
        baseline,
        proposal,
        trainCases,
        // **要接着跑**的条件，不是「已经超了」的条件。写反的后果是「没有任何预算
        // 时一条用例都不跑」，而报告会是一份 skipped=N 的空报告 —— `incomplete`
        // 会挡住采纳，所以症状是「什么都采纳不了」，看起来像提案器坏了
        () => !spending.exceeded(),
      );
    } catch (e) {
      // 验证本身失败（补丁过期、装配错）不该让整轮崩掉：记下来，下一个提案继续
      rejected.push({
        proposal,
        reason: `验证失败: ${e instanceof Error ? e.message : String(e)}`,
      });
      return;
    }
    verified.push(outcome);
    await spending.charge(
      outcome.candidate.costUsd,
      outcome.candidate.costKnown,
      outcome.candidate.tokens,
    );

    if (!outcome.gate.ok) {
      rejected.push({ proposal, reason: outcome.gate.reason });
      return;
    }
    const why = whyReject(outcome, proposal);
    if (why !== undefined) {
      rejected.push({
        proposal,
        reason:
          shrink.required && why === NOT_BETTER
            ? '没有用例变好，且补丁没有真正变小（简化轮要求净减少）'
            : why,
      });
      return;
    }
    // 只记住赢家（或搜索模式下的够格候选），不在这里落盘：留出集验证还没做，
    // 落了就没法拒了。老行为第一条通过即定赢家；搜索模式全收进 viable 再选。
    if (input.search === undefined) winner = outcome;
    else viable.push(outcome);
  };

  // 历史去重必须**先于额度分配**：`maxVerify` 是「这一轮最多验几个」，而「已知答案」
  // 不是候选，它不该占名额。此前去重只在 `consider` 里（`slice` 之后），于是
  // `maxVerify: 1` 且第一条恰好是已知答案时，这一轮零验证 —— 收工理由还会写成
  // 「超过本轮验证上限」，真正的原因却是「都提过了」。更要紧的是它把
  // `resolutionNoteOf` 的建议（加用例再试）变成死路：加完用例重跑，同一条补丁若仍被
  // 判重，人看到的是「用例白加了」。
  const split = splitKnown(input.candidates, input.prior, baseline);
  for (const { proposal, attempt } of split.known) {
    rejected.push({ proposal, reason: duplicateReason(attempt) });
  }
  const fresh = split.fresh;
  for (const proposal of fresh.slice(0, input.maxVerify)) {
    await consider(proposal);
  }
  for (const proposal of fresh.slice(input.maxVerify)) {
    rejected.push({ proposal, reason: `超过本轮验证上限（${input.maxVerify}），本次不验证` });
  }
  // 消融排在备用目标**之前**：它不花模型调用，先成了就省下那一次；没成，备用逻辑不变
  for (const proposal of input.ablating.verify) await consider(proposal);

  /**
   * 备用目标 —— 首选全被否之后，换另一个资产再提一次案。
   *
   * 决策（换谁、还能不能换）都在 `alternate.ts`。`proposals.length > 0` 是必要前提：
   * 一条提案都没有说明模型自己说了「改不出来」，再问一遍只会买到同一个已知答案。
   */
  let alternate: CycleBody['alternate'];
  if (
    winner === undefined &&
    viable.length === 0 &&
    !shrink.required &&
    !spending.exceeded() &&
    proposals.length > 0
  ) {
    const attempt = await alternateFrom(opts, {
      modes: input.modes,
      lessons: input.lessons,
      successes: input.successes,
      audience: input.audience,
      avoided: proposals.map((p) => p.patch.target),
      manifestFacts: input.manifestFacts,
    });
    if (attempt !== undefined) {
      // 这一次提案也花钱，且发生在预算闸之后 —— 不记它，`--max-cost` 会偏低
      await spending.charge(attempt.cost.usd, attempt.cost.known);
      if (attempt.proposal !== undefined) {
        proposals.push(attempt.proposal);
        alternate = {
          modeId: attempt.modeId,
          avoided: attempt.avoided,
          target: attempt.proposal.patch.target,
        };
        await consider(attempt.proposal);
      }
    }
  }

  return { proposals, verified, rejected, winner, viable, budgetStopped, alternate };
}
