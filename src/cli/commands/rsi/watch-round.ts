/**
 * `rsi --watch` 的单轮实现（从 `watch.ts` 拆出，函数行数守卫）：先记序贯账本再跑一轮，
 * 把本轮产出折成 `RoundTick` 并落盘预算窗口。
 */
import { HarnessError } from '../../../errors.js';
import { ALPHA, alphaForSequentialLook } from '../../../evals/gate/significance.js';
import { type RoundStopReason, runRounds } from '../../../rsi/cycle/rounds.js';
import type { RoundTick } from '../../../rsi/cycle/watch.js';
import type { KnobLevel } from '../../../rsi/propose/knobs.js';
import { LlmProposer } from '../../../rsi/propose/propose.js';
import { reserveLook } from '../../../rsi/record/sequential.js';
import { addSpend, DEFAULT_WINDOW_MS } from '../../../rsi/record/spend-ledger.js';
import type { CycleReport } from '../../../rsi/types.js';
import { usd } from '../../../util/usd.js';
import { assetsOf, type CliContext } from '../../context.js';
import type { RemoteStage } from '../../remote/remote-stage.js';
import { say, warn } from '../../render/output.js';
import { tuningOf } from '../run.js';

export interface WatchRoundEnv {
  readonly ctx: CliContext;
  readonly remote: RemoteStage | undefined;
  readonly maxModes: number | undefined;
  readonly maxVerify: number | undefined;
  readonly search: number | undefined;
  readonly maxCost: number | undefined;
  readonly maxTokens: number | undefined;
  readonly knobLevel: KnobLevel;
  readonly requireApproval: KnobLevel;
  /** 跨轮累计（原地更新）：下一轮的 prior 必须包含这一轮 */
  readonly prior: { cost: number; tokens: number };
}

function render(r: CycleReport, round: number): void {
  const cost = r.costKnown ? usd(r.costUsd) : `未知（下限 ${usd(r.costUsd)}）`;
  say(
    `第 ${round} 轮：失败模式 ${r.modes.length} 个，验证 ${r.verified.length} 个，` +
      `采纳 ${r.accepted.length} 条，成本 ${cost}`,
  );
  for (const a of r.accepted) say(`  采纳 ${a.id} → ${a.patch.target}`);
  for (const p of r.pending ?? []) {
    say(`  待批 ${p.id} → ${p.target}（L${p.level}）—— 放行：rsi accept --pending ${p.id}`);
  }
}

export async function runWatchRound(
  env: WatchRoundEnv,
  signal: AbortSignal,
  round: number,
): Promise<RoundTick> {
  const {
    ctx,
    remote,
    maxModes,
    maxVerify,
    search,
    maxCost,
    maxTokens,
    knobLevel,
    requireApproval,
  } = env;
  const { prior } = env;
  // 先记账、后跑轮：崩溃循环不能无限复用同一个 look；写失败则退回进程内计数
  let look = round;
  let alpha = alphaForSequentialLook(ALPHA, round);
  try {
    const reserved = reserveLook(ctx.config);
    if (reserved.note !== undefined) warn(reserved.note);
    look = reserved.look;
    alpha = alphaForSequentialLook(ALPHA, look);
  } catch (e) {
    warn(
      `序贯账本没能落盘（本次按进程内第 ${round} 次计）：${e instanceof Error ? e.message : String(e)}`,
    );
  }
  say(`\n=== 第 ${round} 轮（累计第 ${look} 次看，显著性门槛 α=${alpha.toFixed(4)}）===`);
  const result = await runRounds({
    ...(remote !== undefined
      ? {
          stage: remote.stage,
          runner: remote.runner,
          allowedTargets: (t: string) => remote.canStage(t),
          onAcceptedAssets: async (a: Parameters<RemoteStage['push']>[0]) => {
            await remote.push(a);
          },
        }
      : {}),
    config: ctx.config,
    // 每轮重扫资产：上一轮采纳之后磁盘变了，用旧快照会让这一轮基线仍在旧 prompt 上
    assets: assetsOf(ctx),
    rounds: 1,
    // 每轮新建提案器：它带累计花费状态，复用会把两轮的账并成一条
    makeProposer: () =>
      new LlmProposer(ctx.config, {
        ...(maxModes !== undefined ? { maxModes } : {}),
        onSkip: (modeId, reason) => warn(`  跳过 ${modeId}: ${reason}`),
      }),
    signal,
    onRound: (r: CycleReport) => render(r, round),
    // 常驻 worker 连看的次数越多，族错误率越高：按跨进程累计的 look 用
    // α/(k(k+1)) 支出（累计收敛到 α；重启不清零，见 rsi/record/sequential.ts）
    gateOptions: { alpha },
    ...(ctx.agent !== undefined ? { agent: ctx.agent } : {}),
    ...(maxVerify !== undefined ? { maxVerify } : {}),
    ...(search !== undefined ? { search } : {}),
    ...(maxCost !== undefined ? { maxCostUsd: maxCost } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(prior.cost > 0 ? { priorSpentUsd: prior.cost } : {}),
    ...(prior.tokens > 0 ? { priorTokens: prior.tokens } : {}),
    ...(knobLevel > 0 ? { knobLevel } : {}),
    requireApprovalLevel: requireApproval,
    ...tuningOf(ctx, assetsOf(ctx)),
  });
  const first = result.rounds[0];
  if (first === undefined) {
    throw new HarnessError('rsi.no_signal', '这一轮跑完了却没有产出记录（不该发生）');
  }
  // 先累加再返回 tick：下一轮的 prior 必须包含这一轮（含被闸拦下的那部分）
  prior.cost += first.costUsd;
  prior.tokens += first.tokens ?? 0;
  // 落盘：下一轮哪怕换了进程（被 kill 后由 supervisor 重启）也接得上。
  // 写失败不该让一个已经跑完的轮次变成失败 —— 它只影响「重启后是否还记得」
  try {
    addSpend(
      ctx.config,
      { usd: first.costUsd, tokens: first.tokens ?? 0 },
      { windowMs: DEFAULT_WINDOW_MS },
    );
  } catch (e) {
    warn(`预算窗口没能落盘（重启后会从头计）：${e instanceof Error ? e.message : String(e)}`);
  }
  const tick: RoundTick = {
    accepted: first.accepted.length,
    // 回流条数单独报：零采纳但回流了，下一轮的判据已经变了（见 `RoundTick.promoted`）
    ...(first.holdoutBatch?.promoted === undefined
      ? {}
      : { promoted: first.holdoutBatch.promoted.length }),
    costUsd: first.costUsd,
    costKnown: first.costKnown,
    ...(stopOf(first, result.stopReason) !== undefined
      ? { stop: stopOf(first, result.stopReason) }
      : {}),
  };
  return tick;
}

function stopOf(first: CycleReport, reason: RoundStopReason): RoundTick['stop'] {
  // 「有提案等人批」与「这轮没东西可改」必须分开：`runRounds` 只看得见
  // `accepted.length === 0`，两者在它眼里一模一样，而下一步动作完全相反
  // （叫人放行 vs 别再跑了）
  if ((first.pending?.length ?? 0) > 0 && first.accepted.length === 0) {
    return 'awaiting_approval';
  }
  switch (reason) {
    case 'budget':
      return 'budget';
    case 'no_failures':
      return 'no_failures';
    case 'engineering_only':
      // 与 `no_failures` 一样是「这一轮停手」，抄给 worker 时保留这个区别：
      // 屏幕上「没有失败样本」与「失败都是工程故障」要的下一步完全相反
      return 'engineering_only';
    case 'shrink_stalled':
      return 'shrink_stalled';
    case 'rounds':
    case 'no_progress':
      return undefined;
  }
}
