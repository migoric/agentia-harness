/**
 * 闭环执行的基础步骤：调用一个 job、返回终局读数，以及参数/结果的纯转换。
 *
 * 从 `loop-exec.ts` 拆出来的（行数守卫）：verify 与 rollback 两个子过程也要用它们，
 * 放在 `runLoop` 同一个文件里会让文件越过 400 行，而它们本身与「停止条件」无关。
 */
import type { LoopParams } from './loop-params.js';
import type { LoopSteps } from './loop-types.js';

export type JobOutcome =
  | { readonly kind: 'ok'; readonly jobId: string; readonly summary: Record<string, unknown> }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'error'; readonly message: string };

export interface EvalOutcome {
  readonly report: string;
  readonly passRate: number;
  readonly passed: number;
  readonly total: number;
  readonly costUsd: number | null;
}

export interface RsiOutcome {
  readonly accepted: number;
  readonly stopReason: string;
  readonly cycleId?: string | undefined;
  readonly costUsd?: number | undefined;
}

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

export function pctStr(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

export function evalParamsOf(p: LoopParams): Record<string, unknown> {
  return {
    ...(p.agent !== undefined ? { agent: p.agent } : {}),
    ...(p.timeoutMs !== undefined ? { timeoutMs: p.timeoutMs } : {}),
    ...(p.concurrency !== undefined ? { concurrency: p.concurrency } : {}),
    ...(p.retries !== undefined ? { retries: p.retries } : {}),
    ...(p.repeat !== undefined ? { repeat: p.repeat } : {}),
    ...(p.judge !== undefined ? { judge: p.judge } : {}),
    ...(p.remote !== undefined ? { remote: p.remote } : {}),
  };
}

export function rollbackParamsOf(p: LoopParams): Record<string, unknown> {
  return {
    action: 'rollback',
    ...(p.remote !== undefined ? { remote: p.remote } : {}),
  };
}

export function rsiParamsOf(p: LoopParams, remaining: number | undefined): Record<string, unknown> {
  return {
    rounds: 1,
    ...evalParamsOf(p),
    ...(p.requireApproval !== undefined ? { requireApproval: p.requireApproval } : {}),
    ...(p.knobs !== undefined ? { knobs: p.knobs } : {}),
    ...(remaining !== undefined && remaining > 0 ? { maxCostUsd: round6(remaining) } : {}),
  };
}

export function evalOutcomeOf(s: Record<string, unknown>): EvalOutcome | null {
  if (typeof s.report !== 'string' || typeof s.passRate !== 'number') return null;
  return {
    report: s.report,
    passRate: s.passRate,
    passed: typeof s.passed === 'number' ? s.passed : 0,
    total: typeof s.total === 'number' ? s.total : 0,
    costUsd: typeof s.costUsd === 'number' ? s.costUsd : null,
  };
}

export function rsiOutcomeOf(s: Record<string, unknown>): RsiOutcome | null {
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

export async function execStep(
  steps: LoopSteps,
  kind: 'eval' | 'rsi' | 'rollback',
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<JobOutcome> {
  try {
    const res =
      kind === 'eval'
        ? await steps.eval(params)
        : kind === 'rsi'
          ? await steps.rsi(params)
          : steps.rollback !== undefined
            ? await steps.rollback(params)
            : null;
    if (res === null) return { kind: 'error', message: '当前执行面没有 rollback 步骤' };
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
