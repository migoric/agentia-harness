import type { EvalReport } from '../evals/types.js';
import type { CycleOptions } from './options.js';

export type { CycleOptions } from './options.js';

import type { Spender } from './budget/spender.js';
import { expandSearchPool, runCandidateSearch } from './cycle/candidate-search.js';
import { proposeFrom } from './cycle/cycle-calls.js';
import { type DecideWinnerResult, decideWinner } from './cycle/decide-winner.js';
import { openCycle } from './cycle/open-cycle.js';
import type { Rejection } from './cycle/plan-gates.js';
import { planGates } from './cycle/plan-gates.js';
import { cycleBody } from './cycle/report-build.js';
import { type VerifyCandidatesResult, verifyCandidates } from './cycle/verify-candidates.js';
import { attribute, collectFailures } from './detect/attribute.js';
import { audienceFrom } from './propose/audience.js';
import type { ShrinkState } from './propose/shrink.js';
import type { ManifestFacts } from './record/manifest.js';
import type { CycleReport, FailureMode, Proposal, VerifyOutcome } from './types.js';
import { DEFAULT_ABLATE_GAIN } from './verify/ablate.js';
import { attributionNoteOf, whyNotWorthAccepting } from './verify/verify.js';

/**
 * 一轮 RSI —— 五步编排。
 *
 * **这个函数只做接线，不做判定**。五个阶段各自在 `cycle/` 下：开一轮（`open-cycle.ts`）、
 * 提案（`cycle-calls.ts`）、四道筛（`plan-gates.ts`）、验候选（`verify-candidates.ts`）、
 * 定赢家（`decide-winner.ts`）。留在这里的是四件事：
 *
 * 1. **早退**：基线就超预算 / 一条失败都没有 —— 两条都不该再花钱，而且两条都要落记录；
 * 2. **判据的装配**：`whyReject` 要同时看 modes、shrink、minReduction、ablateMinGain，
 *    只有编排层手里有这四样；
 * 3. **顺序**：筛 → 验 → 留出集 → 落盘，顺序本身就是语义（见各模块文件头）；
 * 4. **记录**：把各阶段的产出按字段清单交给 `cycleBody`。
 *
 * 一条**刻意写死**的规则：**一轮最多采纳一个提案**。理由不是保守，是可归因性：同时
 * 采纳三个改动，评测从 70% 涨到 85%，没人知道是哪一个（或哪个组合）起的作用。下一轮
 * 再坏回去时，你也无法定位。单变量是唯一能让「采纳记录」变成可信知识的做法 —— 而
 * 可信知识正是 RSI 唯一有价值的产出。
 *
 * 代价是慢：一次只能试一个。这个代价是值的，因为 RSI 最贵的不是算力，是
 * **人重新信任一套自己看不懂的提示词**。
 */
export async function runCycle(opts: CycleOptions): Promise<CycleReport> {
  const opened = await openCycle(opts);
  const { cycleId, dryRun, spending, sink, shrink, shrinkFacts, minReduction } = opened;
  const { lessons, successes, prior, fullBaseline, baseline, holdoutBaseline, trainCases } = opened;

  /** 提案之前就收工也落一份空轮记录（含 dryRun：这是 RSI 可审计的唯一物理依据）。
   *  没有 historyConsulted：这条路径根本没走到提案那一步（见 CycleReport 的三态说明）。
   *
   *  字段清单走 `cycleBody`，不在这里手抄一遍：手抄的那 9 个字段里，`pending` 与
   *  `ablate` 是三态的（缺席 / 空 / 有值），漏写一个不会编译失败，只会让那一轮的
   *  记录少一个「确认没有」与「不知道」之间的区别。
   *
   *  `modes` 与 `engineering` 都要带进来：早退分两种，一种是真的没挂（`modes` 空），
   *  一种是挂了但轮不到提案（预算 / 全是工程故障）。后一种写成 `modes: []`，记录读起来
   *  与「这份用例集一条都没挂」一模一样 —— 而 `mode-history.ts` 正是把 `modes: []`
   *  当「那一轮绿过」来截断连续失败计数的（真机 2026-12-06：一次有 2 条失败的轮次被
   *  预算闸拦在归因之前，历史上就变成了一次干净轮，连续两轮的同一失败模式读成了 1 轮）。 */
  const bail = (
    over: boolean,
    engineering: readonly FailureMode[] = [],
    modes: readonly FailureMode[] = [],
  ) =>
    sink.finish(() =>
      cycleBody({
        modes,
        ...(engineering.length === 0 ? {} : { engineering }),
        proposals: [],
        verified: [],
        accepted: [],
        rejected: [],
        baseline: fullBaseline,
        dryRun,
        costUsd: spending.spentUsd,
        costKnown: spending.costKnown,
        budget: spending.snapshot(over),
        shrink: shrinkFacts,
      }),
    );

  // 消融（`--ablate`）：「整份退役会不会更好」的对照实验，机械提案、不走模型
  // （规则与判据都在 `ablate.ts`）。简化轮不做；零失败不再是收工条件。
  const ablateOn = opts.ablate === true && !shrink.required;
  const ablateMinGain = opts.ablateMinGain ?? DEFAULT_ABLATE_GAIN;
  const maxAblate = opts.maxAblate ?? 1;

  const samples = collectFailures(baseline);

  // 归因把两件事分开：**能修的**（`modes`，进提案池）与**不是资产缺陷的**
  // （`engineering`，端点/超时/run 抛出）。分开的判据在 `attribute.ts`，与回归门
  // 排除崩掉的采样是同一个 `isBrokenStopReason`。
  //
  // 只把 `modes` 交给提案器，是因为后者会真花钱：一条「端点 401」的提案跑一轮评测，
  // 得到的还是 401 —— 那不是验证失败，是这一轮本来就不该发生。`engineering` 照样
  // 落盘（下面 `cycleBody`），所以它从「屏幕上的提案」消失，但不从记录里消失。
  //
  // **在预算闸之前**：归因是纯函数、不调模型、不花钱，而它产出的 `modes` 是这一轮
  // 「到底挂没挂」的唯一记录。闸放在它前面，超预算时记录里就只剩 `modes: []`，
  // 回执也只能说「没有失败样本」—— 那句话与同一次运行收尾的「预算用完」正好相反，
  // 而且 `mode-history.ts` 会把 `modes: []` 读成「那一轮绿过」，截断连续失败计数。
  const allModes = attribute(samples);
  const modes = allModes.filter((m) => m.kind !== 'engineering');
  const engineering = allModes.filter((m) => m.kind === 'engineering');

  // 预算闸：基线跑完闸就关了，连提案都不必提（那一步也烧钱）。「瞎」有两种：能读余额的
  // 端点上 reconcile 已对过账，闸按账单判；读不到才退回停机（`blind`）—— 在看不见的
  // 账上继续烧，比事后从账单发现「--max-cost 从未生效」贵得多。
  if (spending.exceeded()) return bail(true, engineering, modes);

  if (samples.length === 0 && !ablateOn) return bail(false);

  // 失败全是工程故障 ⇒ 这一轮没有可提案的东西。仍然落记录（带 `engineering`），
  // 而不是返回一份 `modes: []` —— 那会把「一条都修不了」写成「一条都没挂」。
  if (modes.length === 0 && !ablateOn) return bail(false, engineering);
  const manifestFacts = manifestFactsOf(opts, holdoutBaseline, fullBaseline);
  const whyReject = whyRejectOf({ modes, shrink, minReduction, ablateMinGain });
  // 「这个资产还被哪些用例用着」—— 让提案者提前知道回归门会拿哪一批用例比。
  // 不给它，模型只会盯着失败的那一条改，然后弄坏另一条（真机上连续两轮都是这样）
  const audience = audienceFrom(baseline);
  const proposed = await proposeFrom(opts, {
    modes,
    lessons,
    successes,
    audience,
    // 只说"请简化"不够 —— 必须给出目标字数（`renderShrink`）
    shrink:
      shrink.required && shrink.reason !== undefined
        ? { reason: shrink.reason, minReduction }
        : undefined,
    manifestFacts,
  });
  // 可变：消融与备用目标会往里追加（见下面两段），记录里要能看见它们
  const proposals: Proposal[] = [...proposed.proposals];
  // 提案也烧钱，且发生在预算闸第一次检查之前 —— 只记基线与候选时 `--max-cost`
  // 是系统性偏低的（真模型上一轮提案器可能比一条用例还贵）。成本与产出同一次返回，
  // 不再有「必须先 propose 再读属性」的时序契约。
  await spending.charge(proposed.cost.usd, proposed.cost.known);

  // 候选搜索（`--search <n>`）：多候选反思扩池 —— 避开已提目标逐条再要，直到 n 条
  // 或没有新目标可试。简化轮不做（那一轮只许删与合并，换目标等于换个地方变胖）。
  const searchLimit = opts.search;
  if (searchLimit !== undefined && !shrink.required) {
    await expandSearchPool({
      opts,
      proposals,
      limit: searchLimit,
      spending,
      modes,
      lessons,
      successes,
      audience,
      manifestFacts,
    });
  }

  const plan = planGates({
    opts,
    proposals,
    shrink,
    minReduction,
    baseline,
    facts: manifestFacts,
    ablateOn,
    maxAblate,
  });

  const run = await verifyCandidates({
    opts,
    baseline,
    trainCases,
    spending,
    modes,
    lessons,
    successes,
    audience,
    manifestFacts,
    shrink,
    whyReject,
    proposals,
    candidates: plan.candidates,
    ablating: plan.ablating,
    maxVerify: opts.maxVerify ?? 3,
    prior,
    ...(searchLimit !== undefined ? { search: searchLimit } : {}),
  });

  const settled = await settleRound({
    opts,
    cycleId,
    baseline,
    trainCases,
    spending,
    whyReject,
    dryRun,
    shrink,
    holdoutBaseline,
    run,
    searchLimit,
  });
  const { verified, rejected: runRejected, decided, searched } = settled;

  return sink.finish(() =>
    cycleBody({
      modes,
      engineering,
      proposals,
      verified,
      accepted: decided.accepted,
      // 三处拒绝按发生顺序拼：先筛掉的、再验掉的、最后落盘/留出集拒掉的
      rejected: [...plan.rejected, ...runRejected, ...decided.rejected],
      baseline: fullBaseline,
      dryRun,
      costUsd: spending.spentUsd,
      costKnown: spending.costKnown,
      // 跑完才发现超限也算「预算用完」：`--rounds` 若不据此收工，下一轮会先跑一遍
      // 基线才意识到已经没钱了 —— 那一遍基线是纯粹的浪费
      budget: spending.snapshot(
        run.budgetStopped ||
          searched?.budgetStopped === true ||
          decided.budgetStopped ||
          spending.exceeded(),
      ),
      historyConsulted: lessons.length,
      successesConsulted: successes.length,
      shrink: shrinkFacts,
      ...(decided.holdoutBatch === undefined ? {} : { holdoutBatch: decided.holdoutBatch }),
      ...(run.alternate === undefined ? {} : { alternate: run.alternate }),
      ...(searched === undefined ? {} : { search: searched.facts }),
      ...(decided.pendings.length === 0 ? {} : { pending: decided.pendings }),
      // 三态：缺席 = 没开消融；开了就落盘（哪怕零条），分清「没试」与「试了、技能确实有用」
      ablate: ablateOn
        ? {
            proposed: plan.ablating.verify.length,
            skipped: plan.ablating.skipped,
            minGain: ablateMinGain,
          }
        : undefined,
    }),
  );
}

// 轮次记录的读写都在 `cycles.ts`（那一侧是「记录长什么样」的唯一定义处，
// 读写分家时 schema 与版本迁移迟早会对不上）。这里 re-export 保持既有导入面不变。
export { makeCycleId, writeCycle } from './record/cycles.js';

/** 「这次绿灯证明不了什么」的事实只有编排层知道（它手里有 split 与成本读数），提案器不猜 */
function manifestFactsOf(
  opts: CycleOptions,
  holdoutBaseline: EvalReport | undefined,
  fullBaseline: EvalReport,
): ManifestFacts {
  return {
    holdout: holdoutBaseline !== undefined,
    repeat: opts.repeat ?? 1,
    costKnown: fullBaseline.costKnown,
  };
}

/** 带理由的采纳判据：门放行只是「没变坏」，还得有一项可机械核对的收益 */
function whyRejectOf(ctx: {
  readonly modes: readonly FailureMode[];
  readonly shrink: ShrinkState;
  readonly minReduction: number;
  readonly ablateMinGain: number;
}): (o: VerifyOutcome, p: Proposal) => string | undefined {
  return (o, p) => {
    const mode = ctx.modes.find((m) => m.id === p.modeId);
    return whyNotWorthAccepting(o, {
      shrink: ctx.shrink.required,
      minReduction: ctx.minReduction,
      ...(mode !== undefined ? { mode } : {}),
      ablateMinGain: ctx.ablateMinGain,
    });
  };
}

interface SettleArgs {
  readonly opts: CycleOptions;
  readonly cycleId: string;
  readonly baseline: EvalReport;
  readonly trainCases: readonly string[];
  readonly spending: Spender;
  readonly whyReject: (o: VerifyOutcome, p: Proposal) => string | undefined;
  readonly dryRun: boolean;
  readonly shrink: ShrinkState;
  readonly holdoutBaseline: EvalReport | undefined;
  readonly run: VerifyCandidatesResult;
  readonly searchLimit: number | undefined;
}

interface SettledRound {
  readonly verified: readonly VerifyOutcome[];
  readonly rejected: readonly Rejection[];
  readonly winner: VerifyOutcome | undefined;
  readonly decided: DecideWinnerResult;
  readonly searched: Awaited<ReturnType<typeof runCandidateSearch>> | undefined;
}

/**
 * 验候选之后的收尾：候选搜索（合并 + Pareto 选赢家）→ 留出集与落盘决定。
 *
 * 抽成独立函数（行数守卫）而不是留在 `runCycle`：这一段本身就是一个可单测的
 * 「赢了是谁、落不落盘」决策，和前面的早退/归因/提案不共享中间状态。
 */
async function settleRound(args: SettleArgs): Promise<SettledRound> {
  const { opts, run, spending, searchLimit } = args;
  // 副本交给留出集那一关：它要在原地把同一个提案换成带 `holdout` 读数的那份，
  // 而报告里要用的正是换过之后的这一份（`verifyCandidates` 的返回值是只读快照）
  const verified = [...run.verified];
  // 开了搜索：够格候选先试合并（同目标互补改动）、再按 Pareto 前沿选赢家。
  // 合并候选的结果也追加进 `verified` / `rejected` 与 `spending` —— 与其它候选同一本账。
  const rejected = [...run.rejected];
  const searched =
    searchLimit === undefined
      ? undefined
      : await runCandidateSearch({
          opts,
          baseline: args.baseline,
          trainCases: args.trainCases,
          spending,
          whyReject: args.whyReject,
          viable: run.viable,
          verified,
          rejected,
          limit: searchLimit,
        });
  const winner = searchLimit === undefined ? run.winner : searched?.winner;
  const decided = await decideWinner({
    opts,
    cycleId: args.cycleId,
    winner,
    holdoutBaseline: args.holdoutBaseline,
    verified,
    spending,
    whyReject: args.whyReject,
    dryRun: args.dryRun,
    shrinkNote: suffixOf([
      args.shrink.required
        ? `简化轮（${args.shrink.reason ?? '配额到期'}）—— 采纳标准是"更小"，不是"变好"`
        : undefined,
      winner === undefined ? undefined : attributionNoteOf(winner),
    ]),
  });
  return { verified, rejected, winner, decided, searched };
}

/** 把几条可能缺席的理由拼成一句；全缺席就是 `undefined`（不是空串） */
function suffixOf(parts: readonly (string | undefined)[]): string | undefined {
  const kept = parts.filter((s): s is string => s !== undefined && s !== '');
  return kept.length === 0 ? undefined : kept.join('；');
}
