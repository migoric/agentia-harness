import { spawnSync } from 'node:child_process';
import { HarnessError } from '../../../errors.js';
import {
  ALPHA,
  alphaForSequentialLook,
  sequentialAlphaSpent,
} from '../../../evals/gate/significance.js';
import { assertBudgetEnforceable } from '../../../rsi/budget/budget-guard.js';
import { runWatch, stopReasonText, type WatchReport } from '../../../rsi/cycle/watch.js';
import { parseApprovalLevel, parseKnobLevel } from '../../../rsi/propose/knobs.js';
import { holdRsiLock } from '../../../rsi/record/lock-guard.js';
import { readSequential } from '../../../rsi/record/sequential.js';
import { DEFAULT_WINDOW_MS, readSpendWindow } from '../../../rsi/record/spend-ledger.js';
import { appendStop, type StopRecord } from '../../../rsi/record/stops.js';
import { usd } from '../../../util/usd.js';
import { boolFlag, numFlag, strFlag } from '../../args.js';
import { assetsOf, type CliContext } from '../../context.js';
import type { RemoteStage } from '../../remote/remote-stage.js';
import { say, warn } from '../../render/output.js';
import { announceRecovery } from './recover.js';
import { runWatchRound } from './watch-round.js';

/**
 * `harness rsi --watch` —— 常驻推进 RSI 轮次。
 *
 * 这个文件只做**接线**：把 CLI 的 flag 翻译成 `runWatch` 的选项，把「一轮」实现成
 * `runRounds({ rounds: 1 })`。调度语义（锁、心跳、节流、停止条件）全在
 * `rsi/watch.ts` 里，并且**不依赖模型** —— 那种东西必须能被单测钉住。
 *
 * 三条提醒是给运维的（都在输出里说出来，而不是只写在文档里）：
 *
 * 1. **它不 fork 自己**。一个进程一轮一改，靠锁保证单实例；不要再套一层 supervisor
 *    去「保活」，否则两个 supervisor 会互相抢锁 —— 那种故障看起来像 worker 反复重启。
 * 2. **它不做回滚**。回归检测与回滚是 `rsi regress --revert` 的事，且要过指纹校验。
 * 3. **停止条件比「一直跑」重要**。预算、到点、无进展、信号，四条都在开下一轮之前判。
 */
export async function watchCommand(
  ctx: CliContext,
  makeRemote: () => Promise<RemoteStage | undefined>,
): Promise<number> {
  if (boolFlag(ctx.flags, 'dry-run')) {
    throw new HarnessError(
      'config.invalid',
      '--watch 与 --dry-run 不能同时用：dry-run 不落盘，常驻跑它只会把同一轮重复到预算耗尽',
    );
  }
  const every = numFlag(ctx.flags, 'every');
  const maxRounds = numFlag(ctx.flags, 'max-rounds');
  const until = untilMs(strFlag(ctx.flags, 'until'));
  const maxCost = numFlag(ctx.flags, 'max-cost') ?? ctx.config.maxCostUsd;
  const maxTokens = numFlag(ctx.flags, 'max-tokens');
  const maxVerify = numFlag(ctx.flags, 'max-verify');
  const search = numFlag(ctx.flags, 'search');
  if (search !== undefined && (!Number.isInteger(search) || search < 1 || search > 6)) {
    throw new HarnessError('config.invalid', `--search 需要 1–6 的整数（收到 ${String(search)}）`);
  }
  const maxModes = numFlag(ctx.flags, 'max-modes');
  // 与一次性轮次同一个数：常驻形态不该有「换了个入口就能多改一种东西」
  const knobLevel = parseKnobLevel(strFlag(ctx.flags, 'knobs'));
  const requireApproval = parseApprovalLevel(strFlag(ctx.flags, 'require-approval'));
  const isRemote = strFlag(ctx.flags, 'remote') !== undefined;
  /** 停手时把同样一条记录喂给外部命令（webhook / 告警脚本都是它的一层壳） */
  const onStopCmd = strFlag(ctx.flags, 'on-stop');

  /**
   * 常驻形态下「整次运行」跨**进程**：从窗口账里接着算。
   *
   * 只跨轮不够：`priorCost` 活在内存里，被 OOM kill 重启后从 0 开始，于是一个
   * 写死 `--max-cost 2` 的 worker 一夜重启五次就能花掉 10 美元，而每一轮的单轮
   * 花费都在上限内。窗口默认 24h 滚动（见 `spend-ledger.ts`）。
   */
  const carried = readSpendWindow(ctx.config, { windowMs: DEFAULT_WINDOW_MS });
  if (carried.note !== undefined) warn(carried.note);
  const priorCost = carried.window.usd;
  const priorTokens = carried.window.tokens;
  if (priorCost > 0) {
    say(
      `本预算窗口（自 ${new Date(carried.window.startedAt).toISOString()} 起 ` +
        `${DEFAULT_WINDOW_MS / 3_600_000}h）已花 ${usd(priorCost)} —— 重启不清零`,
    );
  }

  const guardNote = assertBudgetEnforceable({
    config: ctx.config,
    assets: assetsOf(ctx),
    ...(ctx.agent !== undefined ? { agent: ctx.agent } : {}),
    ...(maxCost !== undefined ? { maxCostUsd: maxCost } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(isRemote ? { remote: true } : {}),
  });
  if (guardNote !== undefined) warn(guardNote);

  // **先拿锁，再装配远端**：`maybeRemoteStage` 会回收上次崩溃留下的候选、必要时
  // 对齐远端 —— 那两步都在写文件。放在锁外，等于把最危险的动作留给两个进程竞争。
  const lock = holdRsiLock(ctx.config, 'rsi --watch', {
    onReclaim: (why) => warn(`回收了一个陈旧的锁：${why}`),
  });

  try {
    // 上一进程崩在采纳中间态时，先补账再装配远端 —— 顺序反了会带着一份
    // 与磁盘不一致的账本去跑基线，而基线结果看起来完全正常
    announceRecovery(ctx.config);
    const remote = await makeRemote();
    // 判据 1 的起手读数（没配变体时是 undefined）。常驻形态更需要它：这个进程会连跑
    // 许多轮，「线上全程未变」只有在开跑前钉住过一次才有意义
    const onlinePinned = remote?.onlineNote();
    if (onlinePinned !== undefined) say(onlinePinned);

    const controller = new AbortController();
    const stop = (sig: string): void => {
      // 不立刻退出：当前这一轮要跑完（资产写入是原子的，但半轮中断会让这一轮的
      // 成本白花）。信号只表示「别开下一轮」。
      warn(`收到 ${sig}：跑完当前这一轮就停（再按一次不会更快，锁与心跳还需要正常收尾）`);
      controller.abort();
    };
    process.once('SIGINT', () => stop('SIGINT'));
    process.once('SIGTERM', () => stop('SIGTERM'));

    // 序贯看的跨进程累计（`.workspace/rsi/sequential.json`）：重启不把「第 N 次看」清零
    const priorLooks = readSequential(ctx.config);
    if (priorLooks.note !== undefined) warn(priorLooks.note);
    if (priorLooks.ledger.looks > 0) {
      say(
        `本工作区已看过 ${priorLooks.ledger.looks} 次（跨进程累计，α 已支出 ` +
          `${sequentialAlphaSpent(ALPHA, priorLooks.ledger.looks).toFixed(4)} / ${ALPHA}）：` +
          `下一次门槛 α=${alphaForSequentialLook(ALPHA, priorLooks.ledger.looks + 1).toFixed(4)}`,
      );
    }

    say(
      `worker 启动：每轮一改，间隔 ${every ?? 900}s` +
        `${maxRounds !== undefined ? `，最多 ${maxRounds} 轮` : ''}` +
        `${maxCost !== undefined ? `，预算 ${usd(maxCost)}` : ''}` +
        '\n  触发建议：cron / systemd timer 敲一条 `harness rsi --watch`，不要重复起进程（锁会拒绝第二个）',
    );

    const env = {
      ctx,
      remote,
      maxModes,
      maxVerify,
      search,
      maxCost,
      maxTokens,
      knobLevel,
      requireApproval,
      prior: { cost: priorCost, tokens: priorTokens },
    };
    const report = await runWatch({
      config: ctx.config,
      signal: controller.signal,
      lock,
      ...(every !== undefined ? { everySec: every } : {}),
      ...(maxRounds !== undefined ? { maxRounds } : {}),
      ...(until !== undefined ? { until } : {}),
      // 停手留痕：先落盘（无人值守时它是唯一能查到的东西），再外呼。
      // 两步都吞异常 —— 一个已经停下的 worker 不该因为告警通道坏了而变成启动失败
      onStop: (r) => recordStop(ctx, r, onStopCmd),
      // 失败要说原因：只看到「退避重试」而不知道为什么，人会立刻去翻日志
      onRoundError: (err, round) => {
        warn(`第 ${round} 轮失败：${err instanceof Error ? err.message : String(err)}`);
      },
      runRound: (signal, round) => runWatchRound(env, signal, round),
    });

    // 判据 1 的收工核对：变体隔离没生效时它会抛 —— 一个跑了一夜的 worker 若把线上
    // 改成了候选，停手时必须让这件事出现在退出路径上，而不是只留在某一轮的回执里
    const onlineDone = remote === undefined ? undefined : await remote.verifyOnline();
    if (onlineDone !== undefined) say(onlineDone);

    say(
      `\nworker 停止：${stopReasonText(report.stopReason)}；共 ${report.rounds} 轮，有推进 ${report.acceptedRounds} 轮` +
        (report.failures > 0 ? `，${report.failures} 轮失败` : '') +
        (report.costKnown
          ? `，累计 ${usd(report.costUsd)}`
          : `，累计未知（已知下限 ${usd(report.costUsd)}）`),
    );
    // 信号收尾算正常退出：cron 不该把「按我的要求停的」记成失败。
    // 但「连续失败到上限」必须非零：那说明这段时间**一轮都没跑成**，
    // 而 cron 只看得懂退出码 —— 返回 0 等于让一个死掉的 worker 看起来健康。
    return report.stopReason === 'error' ? 1 : 0;
  } finally {
    lock.release();
  }
}

/** `runRounds` 的停止理由 → worker 的停止理由。`rounds`/`no_progress` 由调用方自行判定 */
function untilMs(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const t = Date.parse(raw);
  if (Number.isNaN(t)) {
    throw new HarnessError(
      'config.invalid',
      `--until 要能被 Date.parse 解析（例如 2026-11-29T08:00），收到 "${raw}"`,
    );
  }
  return t;
}

/**
 * 停手留痕：落一条 `stops.jsonl`，可选地喂给外部命令。
 *
 * 顺序是**先落盘、再外呼**：外呼可能超时或被防火墙吞掉，而「停在哪、为什么停、
 * 花了多少」这条事实不能依赖外部世界的可用性。两条都吞异常并 `warn` —— 它们
 * 只影响「事后能不能查」，不该反过来改变这次运行的结果。
 *
 * 外部命令收到的是**同一份 JSON**（一行，写 stdin），所以 webhook、告警脚本、
 * `jq` 管道都是它的一层壳，harness 里不实现任何具体渠道。
 */
function recordStop(ctx: CliContext, report: WatchReport, onStopCmd: string | undefined): void {
  const rec: StopRecord = {
    schema: 1,
    at: new Date().toISOString(),
    reason: report.stopReason,
    rounds: report.rounds,
    // 两个都写：新读者读 `acceptedRounds`，上一版（或外部脚本）读 `accepted`。
    // 只写新的那个，老读者会把「推进了 3 轮」读成 0
    acceptedRounds: report.acceptedRounds,
    accepted: report.acceptedRounds,
    costUsd: report.costUsd,
    costKnown: report.costKnown,
    failures: report.failures,
    ...(report.lastError !== undefined ? { lastError: report.lastError } : {}),
  };
  try {
    say(`停手记录：${appendStop(ctx.config, rec)}`);
  } catch (e) {
    warn(`停手记录没能落盘：${e instanceof Error ? e.message : String(e)}`);
  }
  if (onStopCmd === undefined) return;
  // 同步执行 + 超时：常驻进程退出前必须让外呼落地，否则 `docker stop` 之类
  // 会在子进程还没发出去时就把整棵树收掉。30s 是「够慢的 webhook 也能收尾」的量级；
  // 超时只警告，不影响退出码 —— 通知失败不是运行失败。
  const r = spawnSync(onStopCmd, {
    shell: true,
    input: `${JSON.stringify(rec)}\n`,
    stdio: ['pipe', 'inherit', 'inherit'],
    timeout: 30_000,
    encoding: 'utf8',
  });
  if (r.error !== undefined) {
    warn(`--on-stop 没能执行（${onStopCmd}）：${r.error.message}`);
  } else if (r.status !== 0) {
    warn(`--on-stop 退出码 ${r.status ?? 'null'}（${onStopCmd}）—— 通知失败不算运行失败`);
  }
}
