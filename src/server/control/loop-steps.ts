/**
 * 闭环的执行适配：把「跑一次 eval / rsi」绑到操作台任务队列（`JobManager`）。
 *
 * 闭环**不直接调 runner**：每一段都是操作台可见的 job（有 id、进度、持久化记录、
 * 可取消），并且走同一条串行队列（与 `/v1/run`、手动提交的任务共享上限）。这样
 * 「闭环跑了什么」在任务页就能看到，而不是只存在于一段私有日志里。
 *
 * 单元测试用假的 `StepsFactory` 替换这一层：调度语义（等待审批、预算、停止条件）
 * 不该依赖真模型才能测。
 */
import type { JobManager } from './jobs.js';
import type { LoopSteps, StepResult, StepsFactory } from './loop-types.js';

/** 可被 abort 打断的 sleep：停止/关服时立刻返回，不把间隔等完 */
export function realSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

export function createJobStepsFactory(jobs: JobManager): StepsFactory {
  return (requestedBy) => {
    let currentJobId: string | undefined;
    const run = async (
      kind: 'eval' | 'rsi' | 'release',
      params: Record<string, unknown>,
    ): Promise<StepResult> => {
      const job = jobs.start(kind, params, requestedBy);
      currentJobId = job.id;
      try {
        const done = await jobs.wait(job.id);
        return {
          jobId: job.id,
          summary: done.result?.summary ?? {},
          ...(done.error !== undefined ? { error: done.error } : {}),
          cancelled: done.status === 'cancelled' || done.error?.code === 'job.cancelled',
        };
      } finally {
        if (currentJobId === job.id) currentJobId = undefined;
      }
    };
    const steps: LoopSteps = {
      eval: (params) => run('eval', params),
      rsi: (params) => run('rsi', params),
      // 自动回滚落成 release 任务的 rollback 动作（同样排队、持锁、可审计）
      rollback: (params) => run('release', { ...params, action: 'rollback' }),
      cancelCurrent: () => {
        if (currentJobId === undefined) return;
        try {
          jobs.cancel(currentJobId);
        } catch {
          // 已经结束（或刚好被别处取消）：闭环侧按 signal / cancelled 处理
        }
      },
    };
    return steps;
  };
}
