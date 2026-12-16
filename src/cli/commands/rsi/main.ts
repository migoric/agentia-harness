import { DEFAULT_PER_USD } from '../../../config/balance.js';
import { HarnessError } from '../../../errors.js';
import { lowBalanceWarning } from '../../../rsi/budget/billing.js';
import { assertBudgetEnforceable } from '../../../rsi/budget/budget-guard.js';
import { type RoundStopReason, runRounds } from '../../../rsi/cycle/rounds.js';
import { recurringModes, recurringNote } from '../../../rsi/detect/mode-history.js';
import { parseApprovalLevel, parseKnobLevel } from '../../../rsi/propose/knobs.js';
import { LlmProposer } from '../../../rsi/propose/propose.js';
import { readCycles } from '../../../rsi/record/cycles.js';
import { withRsiLock, withRsiLockAsync } from '../../../rsi/record/lock-guard.js';
import type { CycleReport } from '../../../rsi/types.js';
import { readBalance } from '../../../run/probe/balance.js';
import { usd } from '../../../util/usd.js';
import { boolFlag, numFlag, strFlag } from '../../args.js';
import { modeLine } from './mode-line.js';

// 导入面保持不变：`modeLine` 的实现搬到了 `mode-line.ts`（行数守卫），调用方不用改
export { modeLine };

import { assetsOf, type CliContext } from '../../context.js';
import { maybeRemoteStage, type RemoteStage } from '../../remote/remote-stage.js';
import { json, say, warn } from '../../render/output.js';
import { requireModel } from '../../require-model.js';
import { tuningOf } from '../run.js';
import { rsiCaseCommand } from './case.js';
// 回执排版搬到了 `cycle-render.ts`（行数守卫），调用方不用改
import { renderCycle } from './cycle-render.js';
import { doctor } from './doctor.js';
import { rsiEvidenceCommand } from './evidence.js';
import { journal, ledger, regress, status } from './inspect.js';
import { acceptFrom, acceptPending, proposeFrom, revert } from './manual.js';
import { probeCommand } from './probe.js';
import { announceRecovery } from './recover.js';
import { watchCommand } from './watch.js';

/** `harness rsi [revert|status|propose|accept]` —— 闭环的入口 */
export async function rsiCommand(
  ctx: CliContext,
  sub: string | undefined,
  argsId?: string,
  argsId2?: string,
): Promise<number> {
  // `--remote` 只对「跑轮次」有意义：其余子命令各自只读/回滚，给它一个远程地址
  // 要么被静默忽略（人以为在测远程，其实在测本地），要么得为每个子命令想一套语义
  if (
    strFlag(ctx.flags, 'remote') !== undefined &&
    !(sub === undefined || sub === 'accept' || sub === 'regress')
  ) {
    throw new HarnessError(
      'config.invalid',
      `--remote 只用于跑轮次与回归检查（rsi / rsi --watch / rsi accept / rsi regress），` +
        `不能与 "${sub}" 一起用`,
    );
  }
  if (sub === 'revert') return withRsiLock(ctx.config, 'rsi revert', () => revert(ctx, argsId));
  // 应用待批提案：纯文件操作，**不需要模型凭据**（见 `acceptPending`）。
  // 排在 `requireModel` 之前是刻意的 —— 审批闸要支持「在没配 key 的机器上放行」
  if (sub === 'accept' && strFlag(ctx.flags, 'pending') !== undefined) {
    const id = strFlag(ctx.flags, 'pending') ?? '';
    return withRsiLock(ctx.config, 'rsi accept --pending', () => acceptPending(ctx, id));
  }
  // 体检不需要模型凭据：它回答的正是「为什么现在跑不起来」，而最常见的原因之一
  // 就是凭据没配 —— 让它卡在同一道闸后面，等于把诊断工具锁在故障里
  if (sub === 'doctor') return doctor(ctx);
  // 判定链探针同样不需要凭据、也不需要工程：它判的是「给定两份报告，放不放行」。
  // 排在 `requireModel` 之前的理由与 doctor 一致 —— 一条零成本的判据不该被它要
  // 检查的那件事锁在门外（而且它要能在部署产物上重跑，见 `probe/probe.ts`）
  if (sub === 'probe') return probeCommand(ctx);
  // 用法错误先于凭据错误。`--rounds 0` 与「没配 key」都是退出码 2，但先看到哪个
  // 决定人下一步去改什么：报凭据 ⇒ 他去配一个用完才发现参数还是错的 key。
  // 这三条与 `runRounds` 内部那份一致（那里是库 API 直调时的兜底），只是提前一次。
  assertRsiUsage(ctx);
  requireModel(ctx);
  if (sub === 'status') return status(ctx);
  if (sub === 'ledger') return ledger(ctx);
  // 证据表也只读、也不要凭据：它读的是已经落盘的轮次记录。与 `doctor` 同理 ——
  // 「这套改动到底值不值」这个问题不该被一个没配 key 的机器挡住
  if (sub === 'evidence') return rsiEvidenceCommand(ctx);
  if (sub === 'regress') {
    // 只读：不写候选，所以不需要 allowStaging 那道签字。但 `--revert` 会写资产，
    // 所以整条命令还是进锁 —— 与常驻 worker 并发回滚会把它的归因基础拆掉
    return withRsiLockAsync(ctx.config, 'rsi regress', async () =>
      regress(ctx, undefined, await maybeRemoteStage(ctx, { needsStaging: false })),
    );
  }
  if (sub === 'journal') return journal(ctx);
  if (sub === 'propose') return proposeFrom(ctx);
  // `rsi case` 自带三个动作（draft / list / promote），第三个词是草稿名
  if (sub === 'case') return rsiCaseCommand(ctx, argsId, argsId2);
  if (sub === 'accept') {
    // 手写采纳同样改资产与 journal：与常驻 worker 并发时，两边都会以为自己是
    // 「最近一条采纳」，回滚基准随即错位。锁在远端装配之前拿 —— 那一步也会写文件。
    return withRsiLockAsync(ctx.config, 'rsi accept', async () =>
      acceptFrom(ctx, undefined, await maybeRemoteStage(ctx)),
    );
  }
  // `--watch` 自己拿锁（在装配远端之前），所以这条分支不再进 `withRsiLock`
  if (boolFlag(ctx.flags, 'watch')) return watchCommand(ctx, () => maybeRemoteStage(ctx));
  if (sub !== undefined) {
    throw new HarnessError(
      'config.invalid',
      `rsi 没有子命令 "${sub}"（可用: doctor, probe, evidence, revert, status, ledger, regress, journal, propose, accept, case）`,
    );
  }
  return cycle(ctx, () => maybeRemoteStage(ctx));
}

/**
 * 一次跑完的轮次 —— **先拿锁再装配远端**。
 *
 * 锁的位置有讲究：`maybeRemoteStage` 会做「回收上次崩溃留下的候选」「对齐远端」
 * 两个写动作，把它们留在锁外，等于在最容易出事的窗口里让两个进程同时写。
 * 而 `--watch` 不走这里（它自己持锁并刷心跳，见 `runWatch`）。
 */
async function cycle(
  ctx: CliContext,
  makeRemote: () => Promise<RemoteStage | undefined>,
): Promise<number> {
  return withRsiLockAsync(ctx.config, 'rsi', () => runCycleCommand(ctx, makeRemote));
}

async function runCycleCommand(
  ctx: CliContext,
  makeRemote: () => Promise<RemoteStage | undefined>,
): Promise<number> {
  // 锁在手上、还没开始花钱：先修上一次的中间态（资产已改但账本缺条目）
  announceRecovery(ctx.config);
  const remote = await makeRemote();
  const asJson = boolFlag(ctx.flags, 'json');
  // 判据 1 的起手读数：钉住的时点在预检（任何写之前）。开跑前就把它印出来，是因为
  // 人需要先看到「钉的是哪几个 digest」—— 只有事后那句「全程未变」时，读者无从核对
  const onlinePinned = remote?.onlineNote();
  if (!asJson && onlinePinned !== undefined) say(onlinePinned);
  const rounds = roundsFlag(ctx);
  const maxModes = numFlag(ctx.flags, 'max-modes');
  const maxVerify = numFlag(ctx.flags, 'max-verify');
  // 候选搜索（`--search <n>`，1–6）：多候选反思扩池 + 合并 + Pareto 选择
  const search = numFlag(ctx.flags, 'search');
  if (search !== undefined && (!Number.isInteger(search) || search < 1 || search > 6)) {
    throw new HarnessError('config.invalid', `--search 需要 1–6 的整数（收到 ${String(search)}）`);
  }
  // 配额的触发间隔可临时收窄（例如 CI 里想每 2 条改动就强制简化一次）。
  // 只开放 every：`maxGrowth` 与 `minReduction` 改的是判据的语义，不该由命令行随手调
  const shrinkEvery = numFlag(ctx.flags, 'shrink-every');
  const dryRun = boolFlag(ctx.flags, 'dry-run');
  // 回流开关：缺省开（见 `CycleOptions.noPromoteHoldout`）
  const noPromote = boolFlag(ctx.flags, 'no-promote');
  // 消融三件套：开关 + 每轮上限 + 降幅下限（语义见 rsi/ablate.ts；简化轮内部会自己关掉）
  const ablate = boolFlag(ctx.flags, 'ablate');
  const maxAblate = numFlag(ctx.flags, 'max-ablate');
  const ablateMinGain = numFlag(ctx.flags, 'ablate-min-gain');
  // 结构旋钮（`--knobs`）：0 = 不放开。缺省不带这个 flag 时行为与之前逐位一致
  const knobLevel = parseKnobLevel(strFlag(ctx.flags, 'knobs'));
  // 结构改动的人审闸：缺省 L3（换模型要人批），见 `parseApprovalLevel`
  const requireApproval = parseApprovalLevel(strFlag(ctx.flags, 'require-approval'));
  // `--max-cost` 覆盖配置：CI 里想临时收紧预算不必改文件
  const maxCost = numFlag(ctx.flags, 'max-cost') ?? ctx.config.maxCostUsd;
  // 美元闸在「模型没定价」时读不出数（见 `budget.ts`）—— 开跑前就确认它到底有没有闸，
  // 而不是等花完一圈才发现报告里少了个 $ 号
  const maxTokens = numFlag(ctx.flags, 'max-tokens');
  const guardNote = assertBudgetEnforceable({
    config: ctx.config,
    assets: assetsOf(ctx),
    ...(ctx.agent !== undefined ? { agent: ctx.agent } : {}),
    ...(maxCost !== undefined ? { maxCostUsd: maxCost } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(remote !== undefined ? { remote: true } : {}),
  });
  if (guardNote !== undefined) warn(guardNote);

  // 余额告警：只在配了 `balance.warnBelowUsd` 时多花一次 GET。它说的是**开跑前唯一
  // 确定的事** —— 账户里还剩多少钱。而「跑到一半没钱」的后果很容易被误读成评测结论
  // （一排 stopReason=error 的用例）。
  const warnBelow = ctx.config.balance?.warnBelowUsd;
  if (warnBelow !== undefined) {
    const probe = await readBalance(ctx.config);
    if (probe.ok) {
      const low = lowBalanceWarning(
        probe.snapshot,
        ctx.config.balance?.perUsd ?? DEFAULT_PER_USD,
        warnBelow,
      );
      if (low !== undefined) warn(low);
    }
  }

  const result = await runRounds({
    config: ctx.config,
    assets: assetsOf(ctx),
    rounds,
    // 每轮新建提案器：它带累计花费状态，复用会把两轮的账并成一条
    makeProposer: () =>
      new LlmProposer(ctx.config, {
        ...(maxModes !== undefined ? { maxModes } : {}),
        // 提不出方案的模式要**说出来**：静默跳过会让「这轮为什么没改」无从解释
        onSkip: (modeId, reason) => warn(`  跳过 ${modeId}: ${reason}`),
      }),
    ...(ctx.agent !== undefined ? { agent: ctx.agent } : {}),
    ...(maxVerify !== undefined ? { maxVerify } : {}),
    ...(search !== undefined ? { search } : {}),
    ...(maxCost !== undefined ? { maxCostUsd: maxCost } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(shrinkEvery !== undefined ? { shrinkPolicy: { every: shrinkEvery } } : {}),
    ...(ablate ? { ablate: true } : {}),
    ...(maxAblate !== undefined ? { maxAblate } : {}),
    ...(ablateMinGain !== undefined ? { ablateMinGain } : {}),
    ...(knobLevel > 0 ? { knobLevel } : {}),
    requireApprovalLevel: requireApproval,
    ...(dryRun ? { dryRun: true } : {}),
    ...(noPromote ? { noPromoteHoldout: true } : {}),
    ...(remote !== undefined
      ? {
          stage: remote.stage,
          runner: remote.runner,
          // 远端只有 agent 提示词有文件可写：指向 skill 的提案在这里就拒掉（见 canStage），
          // 而不是等评测跑完再在 stage 阶段抛错
          allowedTargets: (t: string) => remote.canStage(t),
          // 采纳后推远端：不推的话服务还跑旧提示词，而下一轮预检立刻报漂移
          onAcceptedAssets: async (a: Parameters<RemoteStage['push']>[0]) => {
            await remote.push(a);
          },
        }
      : {}),
    ...tuningOf(ctx, assetsOf(ctx)),
    ...(asJson
      ? {}
      : {
          onRound: (report: CycleReport, i: number) => {
            if (rounds > 1) say(`\n=== 第 ${i + 1}/${rounds} 轮 ===`);
            renderCycle(report);
            // 跨轮聚合（C5）：**只建议**，不改判定 —— 不标清楚会被读成又一条门结论
            const note = recurringNote(recurringModes(readCycles(ctx.config)));
            if (note !== '') say(note);
          },
        }),
  });

  // 判据 1 的收工核对：每次 stage/restore 之后都核过，这一次补的是「最后一轮还原 → 收工」
  // 那段窗口（含采纳后的 push）。影子期线上被改了这一轮就不能算数，所以它抛错而不是只警告
  const onlineDone = remote === undefined ? undefined : await remote.verifyOnline();

  if (asJson) {
    json(rounds === 1 ? result.rounds[0] : result);
  } else if (rounds > 1) {
    const why =
      result.stopReason === 'rounds' ? '' : `（提前结束：${stopLabel(result.stopReason)}）`;
    say(`\n共跑 ${result.rounds.length} 轮，采纳 ${result.acceptedRounds} 轮${why}`);
    if (maxCost !== undefined) {
      // 成本未知时不能印一个确切的美元数：它只是**已知部分**的下限
      say(
        result.costKnown
          ? `累计成本 ${usd(result.costUsd)} / ${usd(maxCost)}`
          : `累计成本未知（已知下限 ${usd(result.costUsd)} / ${usd(maxCost)}）—— 有轮次没定价或端点没报计量`,
      );
    }
    if (maxTokens !== undefined) {
      // token 闸与美元闸并行印：读不出成本时它是唯一有意义的那个数
      say(`累计 token ${result.tokens} / ${maxTokens}`);
    }
  }

  if (!asJson && onlineDone !== undefined) say(`\n${onlineDone}`);

  // 「没有失败样本」是正常状态（资产已经够了），不能算失败 —— 否则全绿的仓
  // 跑一次 RSI 就红，CI 会教人忽略这个退出码。
  //
  // `engineering_only` 不在此列：那说明**评测本身跑不起来**（端点/凭据/超时），
  // 这一轮既没有产出也没有结论，给 0 会让 CI 在一个挂掉的端点上保持全绿。
  return result.acceptedRounds > 0 || result.stopReason === 'no_failures' ? 0 : 1;
}

function roundsFlag(ctx: CliContext): number {
  const raw = numFlag(ctx.flags, 'rounds');
  if (raw === undefined) return 1;
  if (!Number.isInteger(raw) || raw < 1) {
    throw new HarnessError('config.invalid', `--rounds 必须是正整数（收到 ${raw}）`);
  }
  return raw;
}

/**
 * 只看 flags 的用法校验 —— 不读磁盘、不发请求，所以能排在凭据检查之前。
 *
 * 与 `runRounds` 里那两条重复是**刻意的**：那边是库 API 的入口（绕过 CLI 也得拦），
 * 这边是 CLI 的顺序保证（用法错要先于环境错被说出来）。文案保持一致，免得同一个
 * 错误在两个入口有两套说法。
 */
function assertRsiUsage(ctx: CliContext): void {
  const rounds = numFlag(ctx.flags, 'rounds');
  if (rounds === undefined) return;
  if (!Number.isInteger(rounds) || rounds < 1) {
    throw new HarnessError('config.invalid', `--rounds 必须是正整数（收到 ${rounds}）`);
  }
  if (rounds > 1 && boolFlag(ctx.flags, 'dry-run')) {
    throw new HarnessError(
      'config.invalid',
      'dryRun 与多轮不能同时用：dry-run 不落盘，资产没变，后面几轮只会重复第一轮',
    );
  }
}

function stopLabel(reason: RoundStopReason): string {
  switch (reason) {
    case 'rounds':
      return '跑满轮数';
    case 'budget':
      return '预算用完';
    case 'no_progress':
      return '本轮没有可采纳的改动';
    case 'no_failures':
      return '没有失败样本';
    case 'engineering_only':
      return '失败样本全是工程故障（端点/超时/run 抛出）—— 该修环境，不是改提示词';
    case 'shrink_stalled':
      return '简化轮没交出可用的删除（配额到期，只接受净简化提案）';
  }
}
