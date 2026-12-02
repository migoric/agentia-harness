import { pickTuning, runSuite } from '../evals/run/run.js';
import type { CycleOptions } from './options.js';

export type { CycleOptions } from './options.js';

import { splitReport } from '../evals/report/split.js';
import { Spender } from './budget/spender.js';
import { applyWinner, type PendingEntry } from './cycle/apply-winner.js';
import { alternateFrom, proposeFrom, verifyWith } from './cycle/cycle-calls.js';
import { makeSink } from './cycle/cycle-sink.js';
import { applyHoldout } from './cycle/holdout-apply.js';
import { cycleBody } from './cycle/report-build.js';
import { attribute, collectFailures } from './detect/attribute.js';
import { audienceFrom } from './propose/audience.js';
import { partitionProtected, protectedReason } from './propose/protect.js';
import { DEFAULT_SHRINK_POLICY, partitionForShrink, shrinkState } from './propose/shrink.js';
import { successesOf } from './propose/successes.js';
import { filterTargets } from './propose/target-filter.js';
import { makeCycleId } from './record/cycles.js';
import { lessonsOf } from './record/ledger.js';
import type { CycleReport, Proposal, VerifyOutcome } from './types.js';
import { type AblateQueue, ablateQueue, DEFAULT_ABLATE_GAIN } from './verify/ablate.js';
import { whyNotWorthAccepting } from './verify/verify.js';

/** 「没有任何用例变好」的原话 —— 简化轮在这句上换成简化轮的说法 */
const NOT_BETTER = '没有任何用例变好（仅"没变差"，不值得改动资产）';

/**
 * 一轮 RSI —— 五步编排。
 *
 * 一条**刻意写死**的规则：**一轮最多采纳一个提案**。
 *
 * 理由不是保守，是可归因性：同时采纳三个改动，评测从 70% 涨到 85%，没人知道是
 * 哪一个（或哪个组合）起的作用。下一轮再坏回去时，你也无法定位。单变量是唯一
 * 能让「采纳记录」变成可信知识的做法 —— 而可信知识正是 RSI 唯一有价值的产出。
 *
 * 代价是慢：一次只能试一个。这个代价是值的，因为 RSI 最贵的不是算力，是
 * **人重新信任一套自己看不懂的提示词**。
 */
export async function runCycle(opts: CycleOptions): Promise<CycleReport> {
  const cycleId = makeCycleId();
  const dryRun = opts.dryRun === true;

  /**
   * 每一轮都落一份记录（含 dryRun）—— 这是 RSI 可审计的唯一物理依据。
   *
   * 写失败的策略是**让整轮失败**：一个「跑了但没记录」的 RSI 轮次比不跑更糟，
   * 因为它动过（或差点动过）资产，事后却无从复盘。
   */
  // 成本账只有一个家（`Spender` → `Budget`）：`spent +=` / `costKnown &&` /
  // `budgetStopped` 曾在这个函数里各写四遍，新增一个花钱阶段就要同步改四处 ——
  // 漏一处的症状是**闸静默偏低**，不报错、只是多花钱。`--rounds` 的上限是整次运行
  // 的（prior 由调用方累加）。
  //
  // 余额窗口也开在这里，因为窗口的边界就是「一轮」；放在 CLI，`--rounds` 得在循环
  // 里再开一次，`--watch` 又是一处。拿不到余额就退回旧行为（估算 + `blind` 停机）：
  // **退化路径必须是旧的正确行为**，不是新的错行为。
  const spending = await Spender.open(opts.config, {
    ...(opts.maxCostUsd !== undefined ? { limitUsd: opts.maxCostUsd } : {}),
    ...(opts.maxTokens !== undefined ? { limitTokens: opts.maxTokens } : {}),
    ...(opts.priorSpentUsd !== undefined ? { priorUsd: opts.priorSpentUsd } : {}),
    ...(opts.priorTokens !== undefined ? { priorTokens: opts.priorTokens } : {}),
    ...(opts.meter !== undefined ? { meter: opts.meter } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
  });
  const { finish } = makeSink(opts.config, cycleId, spending);

  /**
   * 这一轮是普通的「修失败」轮，还是**简化轮**。
   *
   * 在花钱之前算：它决定「这一轮允许改什么」，而这件事必须在提案之前定下来 ——
   * 提完案再筛，等于让模型先用一次调用去写一份注定被丢弃的稿子。
   *
   * 状态从历史现算（`shrink.ts`），不落游标：`cycles/*.json` 已经是采纳与门结论的
   * 唯一真相，再加一个"当前是不是简化轮"的文件，就多了一处会与历史不一致的东西。
   */
  const shrink = shrinkState(opts.config, opts.shrinkPolicy);
  const minReduction = opts.shrinkPolicy?.minReduction ?? DEFAULT_SHRINK_POLICY.minReduction;
  // 三态口径：`required: false` 是「算过、这轮不用简化」，与「旧记录没有这个字段」不同
  const shrinkFacts: NonNullable<CycleReport['shrink']> = {
    required: shrink.required,
    ...(shrink.reason !== undefined ? { reason: shrink.reason } : {}),
    sinceShrink: shrink.sinceShrink,
    growth: shrink.growth,
    basis: shrink.basis,
    costRejects: shrink.costRejects,
  };

  // 先读教训、再跑基线。顺序有代价含义：账本坏了（半截 cycle JSON）要在花掉一遍
  // 评测钱**之前**炸；读失败也绝不能降级成「没有历史」——那正好是「提案器重复
  // 试同一个坏方向」的成因，而它看起来完全正常。
  const lessons = lessonsOf(opts.config);
  // 正向那一半（A3）：这个工程里成立过的改动。与教训同一次读取、同样在花钱之前 ——
  // 账本坏了要在跑评测**之前**炸，而不是等提完案才发现
  const successes = successesOf(opts.config);

  // 完整报告落盘（审计要看到全部用例），但归因与候选排序只准看 train。
  const fullBaseline = await runSuite({
    config: opts.config,
    assets: opts.assets,
    // **必须与候选同一个 runner**。漏了这一句的后果是实测到过的：远程模式下基线跑在本地、
    // 候选跑在服务上 —— 于是一个本地模型与一个远程服务的成绩被放进同一个门里比较，
    // 而报告里看起来完全正常（`model` 字段还都是各自报的）。归因也会失真：本地那次没有
    // 派单，于是「该改哪个资产」永远是空的。
    //
    // 基线不需要 `stage`：它用的就是当前资产，而预检已经保证远端跑的就是这一份。
    ...(opts.runner !== undefined ? { runner: opts.runner } : {}),
    ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
    ...(opts.client !== undefined ? { client: opts.client } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    ...pickTuning(opts),
  });
  const views = splitReport(fullBaseline);
  const baseline = views.train;
  const holdoutBaseline = views.holdout;

  await spending.charge(fullBaseline.costUsd, fullBaseline.costKnown, fullBaseline.tokens);

  // 预算闸：基线跑完闸就关了，连提案都不必提（那一步也烧钱）。「瞎」有两种：能读余额的
  // 端点上 reconcile 已对过账，闸按账单判；读不到才退回停机（`blind`）—— 在看不见的
  // 账上继续烧，比事后从账单发现「--max-cost 从未生效」贵得多。
  /** 提案之前就收工也落一份空轮记录（含 dryRun：这是 RSI 可审计的唯一物理依据）。
   *  没有 historyConsulted：这条路径根本没走到提案那一步（见 CycleReport 的三态说明）。 */
  const bail = (over: boolean) =>
    finish(() => ({
      modes: [],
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
    }));

  if (spending.exceeded()) return bail(true);

  // 消融（`--ablate`）：「整份退役会不会更好」的对照实验，机械提案、不走模型
  // （规则与判据都在 `ablate.ts`）。简化轮不做；零失败不再是收工条件。
  const ablateOn = opts.ablate === true && !shrink.required;
  const ablateMinGain = opts.ablateMinGain ?? DEFAULT_ABLATE_GAIN;
  const maxAblate = opts.maxAblate ?? 1;

  const samples = collectFailures(baseline);
  if (samples.length === 0 && !ablateOn) return bail(false);

  const modes = attribute(samples);
  // 「这次绿灯证明不了什么」的事实只有编排层知道（它手里有 split 与成本读数），提案器不猜
  const manifestFacts = {
    holdout: holdoutBaseline !== undefined,
    repeat: opts.repeat ?? 1,
    costKnown: fullBaseline.costKnown,
  };
  /** 带理由的采纳判据：门放行只是「没变坏」，还得有一项可机械核对的收益 */
  const whyReject = (o: VerifyOutcome, p: Proposal): string | undefined => {
    const mode = modes.find((m) => m.id === p.modeId);
    return whyNotWorthAccepting(o, {
      shrink: shrink.required,
      minReduction,
      ...(mode !== undefined ? { mode } : {}),
      ablateMinGain,
    });
  };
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

  const maxVerify = opts.maxVerify ?? 3;
  const verified: VerifyOutcome[] = [];
  const accepted: Proposal[] = [];
  const rejected: { proposal: Proposal; reason: string }[] = [];
  /** 通过门但等人工批准的结构改动（`--require-approval`），落盘在 approvals/ */
  const pendings: PendingEntry[] = [];
  let winner: VerifyOutcome | undefined;
  let budgetStopped = false;

  // 简化轮：先筛再验（规则在 `shrink.ts`，这里是"用了它"而不是"又写一遍"）。
  // 顺序有成本含义：变胖的提案一条都不跑评测，而简化轮恰好是最缺钱的那一轮。
  // 目标过滤（远程只能改有文件映射的目标）的判据在 `target-filter.ts`，这里只收结果。
  //
  // 授权边界排在**第一条**：被 `rsi.protect` 保护的目标本来就不许改，
  // 连「能不能验」都不必问（`protect.ts`）。理由要进记录 —— 否则事后只看到
  // 「这轮少了一条提案」，分不清「模型没提」与「提了被拦」。
  const guarded = partitionProtected(opts.config, opts.assets, proposals);
  rejected.push(...guarded.blocked);
  const filtered = filterTargets(guarded.allowed, opts.allowedTargets);
  rejected.push(...filtered.rejected);
  const { allowed: candidates, blocked } = partitionForShrink(
    filtered.stageable,
    shrink,
    minReduction,
  );
  rejected.push(...blocked);
  // 消融提案的排队规则（按调用次数排序 / 上限 / 目标过滤）都在 `ablate.ts` —— 这里只收结果
  const ablating: AblateQueue = ablateOn
    ? ablateQueue(baseline, opts.assets, {
        maxAblate,
        facts: manifestFacts,
        ...(opts.allowedTargets !== undefined ? { allowedTargets: opts.allowedTargets } : {}),
      })
    : { verify: [], skipped: 0, rejected: [] };
  rejected.push(...ablating.rejected);
  proposals.push(...ablating.verify);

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
      outcome = await verifyWith(opts, baseline, proposal, views.trainCases);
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
    // 只记住赢家，不在这里落盘：留出集验证还没做，落了就没法拒了
    winner = outcome;
  };

  for (const proposal of candidates.slice(0, maxVerify)) {
    await consider(proposal);
  }

  for (const proposal of candidates.slice(maxVerify)) {
    rejected.push({ proposal, reason: `超过本轮验证上限（${maxVerify}），本次不验证` });
  }

  // 消融排在备用目标**之前**：它不花模型调用，先成了就省下那一次；没成，备用逻辑不变
  for (const proposal of ablating.verify) await consider(proposal);

  /**
   * 备用目标 —— 首选全被否之后，换另一个资产再提一次案。
   *
   * 决策（换谁、还能不能换）都在 `alternate.ts`。`proposals.length > 0` 是必要前提：
   * 一条提案都没有说明模型自己说了「改不出来」，再问一遍只会买到同一个已知答案。
   */
  let alternate: CycleReport['alternate'];
  if (winner === undefined && !shrink.required && !spending.exceeded() && proposals.length > 0) {
    const attempt = await alternateFrom(opts, {
      modes,
      lessons,
      successes,
      audience,
      avoided: proposals.map((p) => p.patch.target),
      manifestFacts,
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

  // 留出集只在赢家身上跑一次（判据与三条失败分支在 `holdout-stage.ts`，接线与
  // 「换个读数之后还值得采纳吗」在 `holdout-apply.ts`）
  let holdoutBatch: CycleReport['holdoutBatch'];
  if (winner !== undefined && holdoutBaseline !== undefined) {
    const staged = await applyHoldout({
      opts,
      cycleId,
      winner,
      baseline: holdoutBaseline,
      verified,
      spending,
      whyReject,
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
      opts,
      winner,
      dryRun,
      ...(shrink.required
        ? {
            shrinkNote: `简化轮（${shrink.reason ?? '配额到期'}）—— 采纳标准是"更小"，不是"变好"`,
          }
        : {}),
    });
    if (applied.kind === 'accepted') accepted.push(winner.proposal);
    else if (applied.kind === 'pending') pendings.push(applied.entry);
    else rejected.push({ proposal: winner.proposal, reason: applied.reason });
  }

  return finish(() =>
    cycleBody({
      modes,
      proposals,
      verified,
      accepted,
      rejected,
      baseline: fullBaseline,
      dryRun,
      costUsd: spending.spentUsd,
      costKnown: spending.costKnown,
      // 跑完才发现超限也算「预算用完」：`--rounds` 若不据此收工，下一轮会先跑一遍
      // 基线才意识到已经没钱了 —— 那一遍基线是纯粹的浪费
      budget: spending.snapshot(budgetStopped || spending.exceeded()),
      historyConsulted: lessons.length,
      successesConsulted: successes.length,
      shrink: shrinkFacts,
      ...(holdoutBatch === undefined ? {} : { holdoutBatch }),
      ...(alternate === undefined ? {} : { alternate }),
      ...(pendings.length === 0 ? {} : { pending: pendings }),
      // 三态：缺席 = 没开消融；开了就落盘（哪怕零条），分清「没试」与「试了、技能确实有用」
      ablate: ablateOn
        ? { proposed: ablating.verify.length, skipped: ablating.skipped, minGain: ablateMinGain }
        : undefined,
    }),
  );
}

// 轮次记录的读写都在 `cycles.ts`（那一侧是「记录长什么样」的唯一定义处，
// 读写分家时 schema 与版本迁移迟早会对不上）。这里 re-export 保持既有导入面不变。
export { makeCycleId, writeCycle } from './record/cycles.js';
