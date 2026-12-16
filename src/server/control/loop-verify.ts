/**
 * 闭环里的两段判定性动作：采纳后验证评测（`verifyEval`）与验证回归时的自动回滚
 * （`autoRollback`）。都不碰运行记录本身 —— 返回 stage 交给 `loop-exec.ts` 落盘，
 * 这样停止条件仍然只有一处。
 */
import type { LoopParams } from './loop-params.js';
import {
  evalOutcomeOf,
  evalParamsOf,
  execStep,
  pctStr,
  rollbackParamsOf,
  round6,
} from './loop-step.js';
import type { LoopStage, LoopSteps } from './loop-types.js';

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

export async function verifyEval(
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

export type RollbackOutcome =
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'failed'; readonly message: string; readonly stage: Omit<LoopStage, 'at'> }
  | {
      readonly kind: 'ok';
      readonly jobId?: string | undefined;
      readonly stage: Omit<LoopStage, 'at'>;
    };

/**
 * 采纳后验证通过率下降时的自动回滚：把最近一次采纳退掉（远端的话连同发布一起推回去）。
 * 返回一个 stage（`kind: 'rollback'`），由调用方落盘并决定停止；回滚失败不假装成功。
 */
export async function autoRollback(
  steps: LoopSteps,
  p: LoopParams,
  signal: AbortSignal,
  round: number,
  delta: number | undefined,
): Promise<RollbackOutcome> {
  const rb = await execStep(steps, 'rollback', rollbackParamsOf(p), signal);
  if (rb.kind === 'cancelled' || signal.aborted) return { kind: 'cancelled' };
  const drop = delta !== undefined ? `${(delta * 100).toFixed(1)}pt` : '未知';
  if (rb.kind === 'error') {
    return {
      kind: 'failed',
      message: `采纳后验证通过率下降，自动回滚失败：${rb.message}`,
      stage: {
        round,
        kind: 'rollback',
        status: 'failed',
        message: `采纳后验证通过率下降（${drop}），自动回滚失败：${rb.message}`,
      },
    };
  }
  const reverted = typeof rb.summary.reverted === 'string' ? rb.summary.reverted : '（未知提案）';
  return {
    kind: 'ok',
    ...(rb.jobId !== undefined ? { jobId: rb.jobId } : {}),
    stage: {
      round,
      kind: 'rollback',
      status: 'ok',
      ...(rb.jobId !== undefined ? { jobId: rb.jobId } : {}),
      message:
        `采纳后验证通过率下降${delta !== undefined ? `（${drop}）` : ''}——` +
        `已自动回滚最近一次采纳（${reverted}）并停在这里`,
    },
  };
}
