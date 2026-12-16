/**
 * 候选搜索（`--search <n>`）：**多候选反思扩池 → 全部验证 → 合并同目标互补候选 →
 * Pareto 前沿选赢家**。
 *
 * 与老行为（first-acceptable）的唯一区别是「怎么花钱、怎么选」：
 * - 老行为：第一条过门又够格的候选就是赢家，其余候选连验证都不跑；
 * - 搜索：候选池最多扩到 n 条（避开已提目标逐条再要，每一条照常记账），验证不再
 *   因第一条通过就停，够格的都收下；同目标上够格的两条若改动行不重叠，再合出一条
 *   「合并候选」验证一次；最后按 Pareto（通过率↑ / 成本↓）从非支配前沿里选赢家。
 *
 * 三条边界，都是刻意的：
 * 1. **仍然一轮只采纳一个** —— 合并候选也是一条普通提案（单目标、单补丁），不破
 *    单变量原则；绝不把两条分别落盘。
 * 2. **反思扩池不碰简化轮** —— 简化轮只许删与合并，换目标再提等于换个地方变胖。
 * 3. **合并失败是读数不是异常** —— 冲突行区间写进 `search.merge.reason`，报告里能
 *    看到「试过合并、没并成、为什么」。
 */
import type { EvalReport } from '../../evals/types.js';
import type { Spender } from '../budget/spender.js';
import type { CycleOptions } from '../options.js';
import type { AudienceOf } from '../propose/propose-prompt.js';
import type { SuccessEntry } from '../propose/successes.js';
import type { ManifestFacts } from '../record/manifest.js';
import type { FailureMode, LessonEntry, Proposal, SearchFacts, VerifyOutcome } from '../types.js';
import { alternateFrom, verifyWith } from './cycle-calls.js';
import type { SearchMergeFacts } from './cycle-report.js';
import { mergeProposals } from './merge-proposal.js';
import { paretoRows, pickFromFront } from './pareto.js';
import type { Rejection } from './plan-gates.js';

export interface ExpandPoolInput {
  readonly opts: CycleOptions;
  /** 原地追加（提案池可变，记录里要能看见扩出来的候选） */
  readonly proposals: Proposal[];
  /** 本轮候选上限（`--search <n>`） */
  readonly limit: number;
  readonly spending: Spender;
  readonly modes: readonly FailureMode[];
  readonly lessons: readonly LessonEntry[];
  readonly successes: readonly SuccessEntry[];
  readonly audience: AudienceOf;
  readonly manifestFacts: ManifestFacts;
}

/**
 * 多候选反思扩池：在原有提案（每模式各一条）之后，避开已提过的目标逐条再要候选，
 * 直到候选数达到上限或没有新目标可试。每条都先记账（提案本身也花钱）。
 */
export async function expandSearchPool(input: ExpandPoolInput): Promise<void> {
  const { proposals, limit, spending } = input;
  while (proposals.length < limit) {
    if (spending.exceeded()) return;
    const attempt = await alternateFrom(input.opts, {
      modes: input.modes,
      lessons: input.lessons,
      successes: input.successes,
      audience: input.audience,
      avoided: proposals.map((p) => p.patch.target),
      manifestFacts: input.manifestFacts,
    });
    if (attempt === undefined) return;
    await spending.charge(attempt.cost.usd, attempt.cost.known);
    const p = attempt.proposal;
    // 没遵守排除表（自定义 Proposer）或已提过同一目标：立刻收手，不空转烧钱
    if (p === undefined || proposals.some((x) => x.patch.target === p.patch.target)) return;
    proposals.push(p);
  }
}

export interface CandidateSearchInput {
  readonly opts: CycleOptions;
  readonly baseline: EvalReport;
  readonly trainCases: readonly string[];
  readonly spending: Spender;
  readonly whyReject: (o: VerifyOutcome, p: Proposal) => string | undefined;
  /** 验证过、过门且过「值得采纳」的候选（验证顺序） */
  readonly viable: readonly VerifyOutcome[];
  /** 本轮已验的候选（原地追加合并候选的结果） */
  readonly verified: VerifyOutcome[];
  /** 本轮拒绝列表（原地追加合并候选被拒的理由） */
  readonly rejected: Rejection[];
  readonly limit: number;
}

export interface CandidateSearchResult {
  readonly winner: VerifyOutcome | undefined;
  readonly facts: SearchFacts;
  readonly budgetStopped: boolean;
}

/** 同目标上按验证顺序找第一条能配对的候选（该目标出现 ≥2 条即取前两条） */
function mergePairOf(viable: readonly VerifyOutcome[]): [VerifyOutcome, VerifyOutcome] | undefined {
  const firstByTarget = new Map<string, VerifyOutcome>();
  for (const o of viable) {
    const target = o.proposal.patch.target;
    const first = firstByTarget.get(target);
    if (first === undefined) {
      firstByTarget.set(target, o);
      continue;
    }
    return [first, o];
  }
  return undefined;
}

function tryMerge(
  input: CandidateSearchInput,
  pair: readonly [VerifyOutcome, VerifyOutcome],
  viable: VerifyOutcome[],
): Promise<{ readonly merge: SearchMergeFacts; readonly budgetStopped: boolean }> {
  const from: [string, string] = [pair[0].proposal.id, pair[1].proposal.id];
  const merged = mergeProposals(pair[0].proposal, pair[1].proposal);
  if (!merged.ok)
    return Promise.resolve({
      merge: { from, ok: false, reason: merged.reason },
      budgetStopped: false,
    });
  const proposal = merged.proposal;
  if (input.spending.exceeded()) {
    return Promise.resolve({
      merge: {
        from,
        proposalId: proposal.id,
        ok: false,
        reason: `预算已用完（${input.spending.describe()}），未验证合并候选`,
      },
      budgetStopped: true,
    });
  }
  return verifyMerged(input, proposal, from, viable);
}

async function verifyMerged(
  input: CandidateSearchInput,
  proposal: Proposal,
  from: readonly [string, string],
  viable: VerifyOutcome[],
): Promise<{ readonly merge: SearchMergeFacts; readonly budgetStopped: boolean }> {
  let outcome: VerifyOutcome;
  try {
    outcome = await verifyWith(
      input.opts,
      input.baseline,
      proposal,
      input.trainCases,
      () => input.spending.exceeded() === false,
    );
  } catch (e) {
    const reason = `验证失败：${e instanceof Error ? e.message : String(e)}`;
    input.rejected.push({ proposal, reason: `合并候选${reason}` });
    return { merge: { from, proposalId: proposal.id, ok: false, reason }, budgetStopped: false };
  }
  input.verified.push(outcome);
  await input.spending.charge(
    outcome.candidate.costUsd,
    outcome.candidate.costKnown,
    outcome.candidate.tokens,
  );
  const why = outcome.gate.ok ? input.whyReject(outcome, proposal) : outcome.gate.reason;
  if (why === undefined) {
    viable.push(outcome);
    return { merge: { from, proposalId: proposal.id, ok: true }, budgetStopped: false };
  }
  input.rejected.push({ proposal, reason: `合并候选被拒：${why}` });
  return { merge: { from, proposalId: proposal.id, ok: false, reason: why }, budgetStopped: false };
}

/** 合并 + Pareto 选择。没够格候选时直接把空读数和空赢家交回去（不合并、不花钱） */
export async function runCandidateSearch(
  input: CandidateSearchInput,
): Promise<CandidateSearchResult> {
  const viable = [...input.viable];
  let merge: SearchMergeFacts | undefined;
  let budgetStopped = false;
  if (viable.length >= 2) {
    const pair = mergePairOf(viable);
    if (pair !== undefined) {
      const tried = await tryMerge(input, pair, viable);
      merge = tried.merge;
      budgetStopped = tried.budgetStopped;
    }
  }
  const rows = paretoRows(
    viable.map((o) => ({
      proposalId: o.proposal.id,
      passRate: o.candidate.passRate,
      costUsd: o.candidate.costUsd,
      costKnown: o.candidate.costKnown,
      tokens: o.candidate.tokens,
    })),
  );
  const winnerId = pickFromFront(rows);
  const winner =
    winnerId === undefined ? undefined : viable.find((o) => o.proposal.id === winnerId);
  const facts: SearchFacts = {
    limit: input.limit,
    verified: input.verified.map((o) => o.proposal.id),
    viable: viable.map((o) => o.proposal.id),
    front: rows.filter((r) => r.onFront).map((r) => r.proposalId),
    ...(winnerId !== undefined ? { winner: winnerId } : {}),
    ...(merge !== undefined ? { merge } : {}),
  };
  return { winner, facts, budgetStopped };
}
