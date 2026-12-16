/**
 * Web 操作面的**执行队列**：eval / rsi / regress / draft / benchmark / dataset 都以 job 形式排队执行。
 *
 * 三条边界（与 `serve.ts` 的 `/v1/run` 同源）：
 * 1. **共享串行队列与上限**：任务也走 serve 那条 `queue()`，不与 `/run` 并发抢成本归因；
 *    队列满时直接 409，不无限堆积「等十分钟再超时」的请求。
 * 2. **执行时持工作区锁**：与 `rsi --watch` / CLI 互斥。排队期间只有预检；真正开跑时
 *    用 `withRsiLockAsync` 拿锁（拿不到 ⇒ job 以 `rsi.gate_blocked` 失败，绝不并发写）。
 * 3. **可取消**：AbortController 传给 runner；取消是「请求停止」而不是「保证没花钱」，
 *    所以终态写 `cancelled`，并保留已产生的进度。
 *
 * job 记录落盘在 `.workspace/jobs/<id>.json`（`job-store.ts`）：重启后历史仍在，
 * 重启时还处于 queued / running 的记录标成 `failed` + `job.interrupted`。**不自动
 * 重跑**——写路径的恢复协议在 RSI 的 journal / pending / approvals 里，这里不另造
 * 一套。真正的产物（报告 / 轮次 / 账本 / 审计）本来就在盘上。
 */
import { randomBytes } from 'node:crypto';
import type { ModelClient } from '@migor/agentia';
import type { AssetSet } from '../../assets/types.js';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import type { BenchParams } from '../../evals/bench/types.js';
import { withRsiLockAsync } from '../../rsi/record/lock-guard.js';
import { readWorkerLock } from '../../rsi/record/worker-lock.js';
import { asKind, type JobKind, normalizeJobParams, tuningOf } from './job-params.js';
import {
  type DatasetJobParams,
  type DraftJobParams,
  type EvalJobParams,
  type JobResult,
  type RegressJobParams,
  type ReleaseJobParams,
  type RsiJobParams,
  type RunBase,
  runBenchmarkJob,
  runDatasetJob,
  runDraftJob,
  runEvalJob,
  runRegressJob,
  runReleaseJob,
  runRsiJob,
} from './job-runners.js';
import { createJobStore } from './job-store.js';

export type { JobKind };
export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface JobProgress {
  readonly stage: string;
  readonly message: string;
  readonly updatedAt: string;
}

export interface JobView {
  readonly id: string;
  readonly kind: JobKind;
  readonly status: JobStatus;
  readonly createdAt: string;
  readonly startedAt?: string | undefined;
  readonly finishedAt?: string | undefined;
  readonly requestedBy: string;
  readonly params: Record<string, unknown>;
  readonly progress: JobProgress;
  readonly result?: { readonly ok: boolean; readonly summary: Record<string, unknown> } | undefined;
  readonly error?: { readonly code: string; readonly message: string } | undefined;
}

interface JobRecord {
  view: JobView;
  readonly controller: AbortController;
}

export interface JobManagerOptions {
  readonly config: HarnessConfig;
  readonly freshAssets: () => AssetSet;
  readonly client?: ModelClient | undefined;
  readonly agent?: string | undefined;
  readonly maxQueue: number;
  readonly queued: () => number;
  readonly enqueue: <T>(fn: () => Promise<T>) => Promise<T>;
}

export interface JobManager {
  start(kind: string, params: Record<string, unknown>, requestedBy: string): JobView;
  get(id: string): JobView | undefined;
  list(limit?: number): JobView[];
  cancel(id: string): JobView;
  /** 等一个任务进入终态（已结束立刻返回；不存在 reject）。闭环按步骤串联时用它 */
  wait(id: string): Promise<JobView>;
}

const MAX_KEPT = 100;

function waitForFinish(
  waiters: Map<string, Array<(v: JobView) => void>>,
  id: string,
): Promise<JobView> {
  return new Promise<JobView>((resolve) => {
    const list = waiters.get(id) ?? [];
    list.push(resolve);
    waiters.set(id, list);
  });
}

/** 重启回读：上次没跑完（queued / running）的标 interrupted，不自动重跑 */
function restoredJob(saved: JobView, at: string): { view: JobView; active: boolean } {
  if (saved.status !== 'queued' && saved.status !== 'running')
    return { view: saved, active: false };
  return {
    active: true,
    view: {
      ...saved,
      status: 'failed',
      finishedAt: at,
      progress: { stage: 'interrupted', message: '服务重启，任务中断', updatedAt: at },
      error: {
        code: 'job.interrupted',
        message: '服务重启中断了这个任务（已产生的报告 / 轮次 / 账本保留）',
      },
    },
  };
}

function dispatchJob(base: RunBase, kind: JobKind, p: Record<string, unknown>): Promise<JobResult> {
  switch (kind) {
    case 'eval':
      return runEvalJob(base, p as unknown as EvalJobParams);
    case 'rsi':
      return runRsiJob(base, p as unknown as RsiJobParams);
    case 'regress':
      return runRegressJob(base, p as unknown as RegressJobParams);
    case 'draft':
      return runDraftJob(base, p as unknown as DraftJobParams);
    case 'benchmark':
      return runBenchmarkJob(base, p as unknown as BenchParams);
    case 'dataset':
      return runDatasetJob(base, p as unknown as DatasetJobParams);
    case 'release':
      return runReleaseJob(base, p as unknown as ReleaseJobParams);
  }
}

export function createJobManager(opts: JobManagerOptions): JobManager {
  const store = createJobStore(opts.config);
  const jobs = new Map<string, JobRecord>();
  const waiters = new Map<string, Array<(v: JobView) => void>>();

  const restoreAt = new Date().toISOString();
  for (const saved of store.load().slice(-MAX_KEPT)) {
    const { view, active } = restoredJob(saved, restoreAt);
    jobs.set(view.id, { controller: new AbortController(), view });
    if (active) store.save(view);
  }

  function touch(rec: JobRecord, stage: string, message: string): void {
    rec.view = {
      ...rec.view,
      progress: { stage, message, updatedAt: new Date().toISOString() },
    };
  }

  function finish(rec: JobRecord, patch: Partial<JobView>): void {
    rec.view = {
      ...rec.view,
      ...patch,
      finishedAt: new Date().toISOString(),
    };
    store.save(rec.view);
    const ws = waiters.get(rec.view.id);
    if (ws !== undefined) {
      waiters.delete(rec.view.id);
      for (const w of ws) w(rec.view);
    }
    trim();
  }

  function trim(): void {
    if (jobs.size <= MAX_KEPT) return;
    for (const [id, j] of jobs) {
      if (jobs.size <= MAX_KEPT) break;
      if (j.view.status === 'queued' || j.view.status === 'running') continue;
      jobs.delete(id);
    }
  }

  async function execute(rec: JobRecord): Promise<void> {
    if (rec.view.status === 'cancelled') return;
    if (rec.controller.signal.aborted) {
      finish(rec, {
        status: 'cancelled',
        error: { code: 'job.cancelled', message: '排队期间被取消' },
      });
      return;
    }
    rec.view = { ...rec.view, status: 'running', startedAt: new Date().toISOString() };
    store.save(rec.view);
    touch(rec, 'starting', '正在获取工作区锁…');
    try {
      const result = await withRsiLockAsync(
        opts.config,
        `web job ${rec.view.kind}`,
        async (): Promise<JobResult> => {
          touch(rec, 'running', '开始执行');
          const requestedAgent =
            typeof rec.view.params.agent === 'string' ? rec.view.params.agent : opts.agent;
          const base = {
            config: opts.config,
            assets: opts.freshAssets(),
            ...(requestedAgent !== undefined ? { agent: requestedAgent } : {}),
            ...(opts.client !== undefined ? { client: opts.client } : {}),
            signal: rec.controller.signal,
            jobId: rec.view.id,
            requestedBy: rec.view.requestedBy,
            tuning: tuningOf(rec.view.params),
            onProgress: (message: string) => touch(rec, 'running', message),
          };
          return dispatchJob(base, rec.view.kind, rec.view.params);
        },
      );
      if (rec.controller.signal.aborted) {
        finish(rec, {
          status: 'cancelled',
          result: { ok: false, summary: result.summary },
          error: { code: 'job.cancelled', message: '执行中被取消（已产生的记录保留）' },
        });
        return;
      }
      finish(rec, {
        status: result.ok ? 'succeeded' : 'failed',
        result: { ok: result.ok, summary: result.summary },
      });
      touch(rec, 'done', result.ok ? '执行完成' : '执行完成，但结论未达标');
    } catch (e) {
      const code = e instanceof HarnessError ? e.code : 'internal';
      const message = e instanceof Error ? e.message : String(e);
      if (rec.controller.signal.aborted) {
        finish(rec, {
          status: 'cancelled',
          error: { code: 'job.cancelled', message: `执行中被取消：${message}` },
        });
      } else {
        finish(rec, { status: 'failed', error: { code, message } });
      }
    }
  }

  return {
    start(kind, params, requestedBy) {
      const k = asKind(kind);
      const normalized = normalizeJobParams(k, params);
      for (const j of jobs.values()) {
        if (j.view.kind === k && (j.view.status === 'queued' || j.view.status === 'running')) {
          throw new HarnessError(
            'control.conflict',
            `已有同类型的 ${k} 任务在进行（${j.view.id}，${j.view.status}）：` +
              '等它结束或取消后再提交（同类型不并发，避免两轮互相覆盖）',
          );
        }
      }
      // 与 --watch / CLI 的互斥前置：锁活着时直接 409，不排队等一个注定失败的任务
      const state = readWorkerLock(opts.config);
      if (state?.alive) {
        throw new HarnessError(
          'control.conflict',
          `工作区正被另一个进程占用（${state.lock.command ?? '未知命令'}，pid ${state.lock.pid}）：` +
            `${state.reason}。等它结束再提交任务`,
        );
      }
      if (opts.queued() >= opts.maxQueue) {
        throw new HarnessError(
          'control.conflict',
          `队列已满（上限 ${opts.maxQueue} 个，含正在执行的）—— 等前面的任务结束再试`,
        );
      }
      const id = `job-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
      const now = new Date().toISOString();
      const rec: JobRecord = {
        controller: new AbortController(),
        view: {
          id,
          kind: k,
          status: 'queued',
          createdAt: now,
          requestedBy,
          params: normalized,
          progress: { stage: 'queued', message: '排队中', updatedAt: now },
        },
      };
      jobs.set(id, rec);
      store.save(rec.view);
      void opts.enqueue(() => execute(rec)).catch(() => undefined);
      return rec.view;
    },
    wait(id) {
      const rec = jobs.get(id);
      if (rec === undefined) {
        return Promise.reject(new HarnessError('control.not_found', `没有这个任务：${id}`));
      }
      const s = rec.view.status;
      if (s !== 'queued' && s !== 'running') return Promise.resolve(rec.view);
      return waitForFinish(waiters, id);
    },
    get(id) {
      return jobs.get(id)?.view;
    },
    list(limit = 20) {
      const n = Math.max(1, Math.min(Math.trunc(limit), MAX_KEPT));
      return [...jobs.values()]
        .map((j) => j.view)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
        .slice(0, n);
    },
    cancel(id) {
      const rec = jobs.get(id);
      if (rec === undefined) throw new HarnessError('control.not_found', `没有这个任务：${id}`);
      const s = rec.view.status;
      if (s === 'succeeded' || s === 'failed' || s === 'cancelled') {
        throw new HarnessError('control.conflict', `任务已结束（${s}），无法取消`);
      }
      rec.controller.abort();
      if (s === 'queued') {
        finish(rec, {
          status: 'cancelled',
          error: { code: 'job.cancelled', message: '排队期间被取消' },
        });
      } else {
        touch(rec, 'cancelling', '已请求取消，等待当前步骤停下…');
      }
      return rec.view;
    },
  };
}
