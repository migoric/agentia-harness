/**
 * 闭环的执行序列（不碰管理器/文件，只依赖注入的 steps 与回调，方便用假 steps 测）。
 *
 * 一轮的样子：
 *   基线评测（仅开头一次）→ RSI 一轮（`runRounds` 1 轮）
 *     ├─ 产生待批提案 → 停在这里等人工 accept / reject（状态 awaiting_approval）
 *     ├─ 自动采纳     → 继续
 *     └─ 没采纳也没待批 → 无进展计数；连续两次停（no_progress）
 *   采纳后验证评测（全量 eval）→ 与上一次全量报告比通过率 → 下一轮
 *
 * 停止条件是**开下一轮之前**判断（与 `rsi --watch` 同一立场）：预算、轮数、取消、
 * 审批全拒、RSI 自报的终止原因（no_failures / engineering_only / shrink_stalled /
 * budget / no_progress）。
 */
import type { LoopParams } from './loop-params.js';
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

const NO_PROGRESS_LIMIT = 2;
/** RSI 自己声明「这一轮走到头了」的停止原因：值得直接把闭环收掉 */
const RSI_TERMINAL: readonly string[] = [
  'no_failures',
  'engineering_only',
  'shrink_stalled',
  'budget',
  'no_progress',
];

type JobOutcome =
  | { readonly kind: 'ok'; readonly jobId: string; readonly summary: Record<string, unknown> }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'error'; readonly message: string };

interface EvalOutcome {
  readonly report: string;
  readonly passRate: number;
  readonly passed: number;
  readonly total: number;
  readonly costUsd: number | null;
}

interface RsiOutcome {
  readonly accepted: number;
  readonly stopReason: string;
  readonly cycleId?: string | undefined;
  readonly costUsd?: number | undefined;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

function pctStr(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function evalParamsOf(p: LoopParams): Record<string, unknown> {
  return {
    ...(p.agent !== undefined ? { agent: p.agent } : {}),
    ...(p.timeoutMs !== undefined ? { timeoutMs: p.timeoutMs } : {}),
    ...(p.concurrency !== undefined ? { concurrency: p.concurrency } : {}),
    ...(p.retries !== undefined ? { retries: p.retries } : {}),
    ...(p.repeat !== undefined ? { repeat: p.repeat } : {}),
    ...(p.judge !== undefined ? { judge: p.judge } : {}),
  };
}

function rsiParamsOf(p: LoopParams, remaining: number | undefined): Record<string, unknown> {
  return {
    rounds: 1,
    ...evalParamsOf(p),
    ...(p.requireApproval !== undefined ? { requireApproval: p.requireApproval } : {}),
    ...(p.knobs !== undefined ? { knobs: p.knobs } : {}),
    ...(remaining !== undefined && remaining > 0 ? { maxCostUsd: round6(remaining) } : {}),
  };
}

function evalOutcomeOf(s: Record<string, unknown>): EvalOutcome | null {
  if (typeof s.report !== 'string' || typeof s.passRate !== 'number') return null;
  return {
    report: s.report,
    passRate: s.passRate,
    passed: typeof s.passed === 'number' ? s.passed : 0,
    total: typeof s.total === 'number' ? s.total : 0,
    costUsd: typeof s.costUsd === 'number' ? s.costUsd : null,
  };
}

function rsiOutcomeOf(s: Record<string, unknown>): RsiOutcome | null {
  if (typeof s.stopReason !== 'string' || typeof s.acceptedRounds !== 'number') return null;
  const cycles = Array.isArray(s.cycles) ? s.cycles : [];
  const last = cycles[cycles.length - 1];
  return {
    accepted: s.acceptedRounds,
    stopReason: s.stopReason,
    ...(typeof last === 'string' ? { cycleId: last } : {}),
    ...(typeof s.costUsd === 'number' ? { costUsd: s.costUsd } : {}),
  };
}

async function execStep(
  steps: LoopSteps,
  kind: 'eval' | 'rsi',
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<JobOutcome> {
  try {
    const res = kind === 'eval' ? await steps.eval(params) : await steps.rsi(params);
    if (res.cancelled) return { kind: 'cancelled' };
    if (res.error !== undefined) {
      return { kind: 'error', message: `${res.error.code}：${res.error.message}` };
    }
    return { kind: 'ok', jobId: res.jobId, summary: res.summary };
  } catch (e) {
    if (signal.aborted) return { kind: 'cancelled' };
    return { kind: 'error', message: errText(e) };
  }
}

type VerifyOutcome =
  | { readonly kind: 'cancelled' }
  | {
      readonly kind: 'error';
      readonly message: string;
      readonly stage: Omit<LoopStage, 'at'>;
      readonly summary?: Record<string, unknown>;
    }
  | {
      readonly kind: 'ok';
      readonly summary: Record<string, unknown>;
      readonly stage: Omit<LoopStage, 'at'>;
      readonly report: string;
      readonly rate: number;
    };

async function verifyEval(
  steps: LoopSteps,
  p: LoopParams,
  signal: AbortSignal,
  round: number,
  baselineRate: number | undefined,
): Promise<VerifyOutcome> {
  const vout = await execStep(steps, 'eval', evalParamsOf(p), signal);
  if (vout.kind === 'cancelled' || signal.aborted) return { kind: 'cancelled' };
  if (vout.kind === 'error') {
    return {
      kind: 'error',
      message: vout.message,
      stage: {
        round,
        kind: 'verify',
        status: 'failed',
        message: `采纳后验证评测失败：${vout.message}`,
      },
    };
  }
  const ev = evalOutcomeOf(vout.summary);
  if (ev === null) {
    return {
      kind: 'error',
      message: '验证评测结果形状不对',
      summary: vout.summary,
      stage: {
        round,
        kind: 'verify',
        status: 'failed',
        jobId: vout.jobId,
        message: '验证评测返回缺少 report / passRate',
      },
    };
  }
  const delta = baselineRate === undefined ? undefined : round6(ev.passRate - baselineRate);
  return {
    kind: 'ok',
    summary: vout.summary,
    report: ev.report,
    rate: ev.passRate,
    stage: {
      round,
      kind: 'verify',
      status: delta !== undefined && delta < 0 ? 'failed' : 'ok',
      jobId: vout.jobId,
      report: ev.report,
      passRate: ev.passRate,
      ...(delta !== undefined ? { deltaPassRate: delta } : {}),
      ...(ev.costUsd !== null ? { costUsd: ev.costUsd } : {}),
      message:
        `采纳后评测 ${ev.passed}/${ev.total}（通过率 ${pctStr(ev.passRate)}` +
        `${delta !== undefined ? `，较上次 ${delta >= 0 ? '+' : ''}${(delta * 100).toFixed(1)}pt` : ''}）`,
    },
  };
}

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
      run = { ...run, baselineReport: v.report };
      baselineRate = v.rate;
      stage(v.stage);
      deps.onChanged?.();
    }
  }
}
