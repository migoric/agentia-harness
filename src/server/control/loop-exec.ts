/**
 * 闭环的执行序列（不碰管理器/文件，只依赖注入的 steps 与回调，方便用假 steps 测）。
 *
 * 一轮的样子：
 *   基线评测（仅开头一次）→ RSI 一轮（`runRounds` 1 轮）
 *     ├─ 产生待批提案 → 停在这里等人工 accept / reject（状态 awaiting_approval）
 *     ├─ 自动采纳     → 继续
 *     └─ 没采纳也没待批 → 无进展计数；连续两次停（no_progress）
 *   采纳后验证评测（全量 eval）→ 与上一次全量报告比通过率 → 回归则自动回滚并停
 *
 * 停止条件是**开下一轮之前**判断（与 `rsi --watch` 同一立场）：预算、轮数、取消、
 * 审批全拒、RSI 自报的终止原因（no_failures / engineering_only / shrink_stalled /
 * budget / no_progress）、以及验证回归后的自动回滚（`rolled_back`）。
 */
import {
  evalOutcomeOf,
  evalParamsOf,
  execStep,
  pctStr,
  round6,
  rsiOutcomeOf,
  rsiParamsOf,
} from './loop-step.js';
import { realSleep } from './loop-steps.js';
import type {
  ApprovalOutcome,
  LoopDeps,
  LoopRun,
  LoopStage,
  LoopSteps,
  LoopStopReason,
  WaitApproval,
} from './loop-types.js';
import { autoRollback, verifyEval } from './loop-verify.js';

const NO_PROGRESS_LIMIT = 2;
/** RSI 自己声明「这一轮走到头了」的停止原因：值得直接把闭环收掉 */
const RSI_TERMINAL: readonly string[] = [
  'no_failures',
  'engineering_only',
  'shrink_stalled',
  'budget',
  'no_progress',
];

export async function runLoop(
  deps: LoopDeps,
  steps: LoopSteps,
  signal: AbortSignal,
  init: LoopRun,
  persist: (run: LoopRun) => void,
  waitApproval: WaitApproval,
): Promise<LoopRun> {
  const now = deps.now ?? (() => new Date().toISOString());
  const sleep = deps.sleep ?? realSleep;
  const listPending = deps.listPending ?? (() => []);
  const p = init.params;
  let run = init;
  let baselineRate: number | undefined;

  const save = (next: LoopRun, s?: Omit<LoopStage, 'at'>): LoopRun => {
    run = s === undefined ? next : { ...next, stages: [...next.stages, { at: now(), ...s }] };
    persist(run);
    return run;
  };
  const stage = (s: Omit<LoopStage, 'at'>): void => {
    save(run, s);
  };
  const addCost = (summary: Record<string, unknown>): void => {
    const usd = typeof summary.costUsd === 'number' ? summary.costUsd : 0;
    const known = summary.costKnown !== false;
    run = { ...run, costUsd: round6(run.costUsd + usd), costKnown: run.costKnown && known };
  };
  const finish = (reason: LoopStopReason, message?: string): LoopRun =>
    save({
      ...run,
      status: 'done',
      stopReason: reason,
      finishedAt: now(),
      ...(message !== undefined ? { lastError: message } : {}),
    });
  const aborted = (): LoopRun =>
    finish(signal.reason === 'server_closed' ? 'server_closed' : 'cancelled');

  if (p.baseline) {
    stage({ round: 0, kind: 'baseline', status: 'info', message: '基线评测开始' });
    const out = await execStep(steps, 'eval', evalParamsOf(p), signal);
    if (out.kind === 'cancelled' || signal.aborted) return aborted();
    if (out.kind === 'error') {
      stage({
        round: 0,
        kind: 'baseline',
        status: 'failed',
        message: `基线评测失败：${out.message}`,
      });
      return finish('error', out.message);
    }
    const ev = evalOutcomeOf(out.summary);
    addCost(out.summary);
    if (ev === null) {
      stage({
        round: 0,
        kind: 'baseline',
        status: 'failed',
        jobId: out.jobId,
        message: '基线评测返回缺少 report / passRate',
      });
      return finish('error', '基线评测结果形状不对');
    }
    run = { ...run, baselineReport: ev.report };
    baselineRate = ev.passRate;
    stage({
      round: 0,
      kind: 'baseline',
      status: ev.passed === ev.total ? 'ok' : 'info',
      jobId: out.jobId,
      report: ev.report,
      passRate: ev.passRate,
      ...(ev.costUsd !== null ? { costUsd: ev.costUsd } : {}),
      message: `基线评测 ${ev.passed}/${ev.total}（通过率 ${pctStr(ev.passRate)}）`,
    });
    deps.onChanged?.();
  }

  let round = 0;
  let noProgress = 0;
  for (;;) {
    if (signal.aborted) return aborted();
    if (p.maxRounds !== undefined && round >= p.maxRounds) return finish('max_rounds');
    if (p.budgetUsd !== undefined && run.costUsd >= p.budgetUsd) return finish('budget');
    round += 1;
    if (round > 1 && p.everySec > 0) {
      await sleep(p.everySec * 1000, signal);
      if (signal.aborted) return aborted();
    }
    run = { ...run, rounds: round };

    const beforePending = new Set(listPending());
    const remaining = p.budgetUsd === undefined ? undefined : p.budgetUsd - run.costUsd;
    const out = await execStep(steps, 'rsi', rsiParamsOf(p, remaining), signal);
    if (out.kind === 'cancelled' || signal.aborted) return aborted();
    if (out.kind === 'error') {
      stage({ round, kind: 'rsi', status: 'failed', message: `RSI 执行失败：${out.message}` });
      return finish('error', out.message);
    }
    addCost(out.summary);
    const rsi = rsiOutcomeOf(out.summary);
    if (rsi === null) {
      stage({
        round,
        kind: 'rsi',
        status: 'failed',
        jobId: out.jobId,
        message: 'RSI 返回缺少 acceptedRounds / stopReason',
      });
      return finish('error', 'RSI 结果形状不对');
    }
    const newPending = listPending().filter((id) => !beforePending.has(id));
    stage({
      round,
      kind: 'rsi',
      status: rsi.accepted > 0 ? 'ok' : newPending.length > 0 ? 'waiting' : 'info',
      jobId: out.jobId,
      ...(rsi.cycleId !== undefined ? { cycleId: rsi.cycleId } : {}),
      accepted: rsi.accepted,
      rsiStopReason: rsi.stopReason,
      ...(rsi.costUsd !== undefined ? { costUsd: rsi.costUsd } : {}),
      message:
        `RSI 第 ${round} 轮：采纳 ${rsi.accepted} 条（${rsi.stopReason}）` +
        `${newPending.length > 0 ? `，${newPending.length} 条待批` : ''}`,
    });
    deps.onChanged?.();

    let accepted = rsi.accepted > 0;
    if (newPending.length > 0) {
      run = { ...run, status: 'awaiting_approval', pendingIds: newPending };
      stage({
        round,
        kind: 'approval',
        status: 'waiting',
        pendingIds: newPending,
        message: `等待人工审批 ${newPending.length} 条（到操作台「审批」或 POST /api/approvals/:id/{accept,reject}）`,
      });
      const outcomes: Record<string, ApprovalOutcome> | null = await waitApproval(
        newPending,
        signal,
      );
      if (outcomes === null || signal.aborted) return aborted();
      const acceptedIds = newPending.filter((id) => outcomes[id] === 'accepted');
      accepted = acceptedIds.length > 0;
      run = { ...run, status: 'running', pendingIds: undefined };
      stage({
        round,
        kind: 'approval',
        status: accepted ? 'ok' : 'failed',
        pendingIds: newPending,
        message: accepted
          ? `审批通过 ${acceptedIds.length}/${newPending.length} 条`
          : `审批全部拒绝（${newPending.length} 条）—— 闭环停在这里，需要人决定下一步`,
      });
      deps.onChanged?.();
      if (!accepted) return finish('approval_rejected');
    }
    if (!accepted) {
      if (RSI_TERMINAL.includes(rsi.stopReason)) {
        return finish(rsi.stopReason as LoopStopReason);
      }
      noProgress += 1;
      if (noProgress >= NO_PROGRESS_LIMIT) return finish('no_progress');
      continue;
    }
    noProgress = 0;
    run = { ...run, acceptedRounds: run.acceptedRounds + 1 };

    if (p.verifyAfterAccept) {
      stage({ round, kind: 'verify', status: 'info', message: '采纳后验证评测开始' });
      const v = await verifyEval(steps, p, signal, round, baselineRate);
      if (v.kind === 'cancelled') return aborted();
      if (v.kind === 'error') {
        if (v.summary !== undefined) addCost(v.summary);
        stage(v.stage);
        return finish('error', v.message);
      }
      addCost(v.summary);
      stage(v.stage);
      deps.onChanged?.();
      if (p.autoRollback && v.stage.status === 'failed') {
        const rb = await autoRollback(steps, p, signal, round, v.stage.deltaPassRate);
        if (rb.kind === 'cancelled') return aborted();
        stage(rb.stage);
        deps.onChanged?.();
        if (rb.kind === 'failed') return finish('error', rb.message);
        return finish('rolled_back');
      }
      run = { ...run, baselineReport: v.report };
      baselineRate = v.rate;
    }
  }
}
