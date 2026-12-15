/**
 * 在线闭环管理器：把「基线评测 → RSI → 待批 → 采纳后验证」跑成一条服务端常驻的线。
 *
 * 它是操作台的编排层，不直接写资产：每一步都落到 `JobManager` 的 eval / rsi job
 * （走同一条串行队列与工作区锁），审批走同一个 approvals 目录，验证评测的写报告
 * 走 `runSuite` + history。因此「谁改了什么」仍然只有 RSI journal / 审计这两个出处。
 *
 * 与 CLI `rsi --watch` 的分工：`--watch` 是纯轮次循环（不等人批时遇批即停、不留
 * 状态给 web）；这里的闭环额外承担「等审批 → 审批后自动跑验证评测 → 对照基线」，
 * 并把整条线（含每段 job 与报告）持久化给页面。两者互斥靠同一个 worker 锁：
 * 启动前发现锁活着直接 409。
 */
import { randomBytes } from 'node:crypto';
import { HarnessError } from '../../errors.js';
import { readWorkerLock } from '../../rsi/record/worker-lock.js';
import { runLoop } from './loop-exec.js';
import { normalizeLoopParams } from './loop-params.js';
import { readLoopRuns, writeLoopRun } from './loop-store.js';
import type {
  ApprovalOutcome,
  LoopDeps,
  LoopManager,
  LoopRun,
  LoopStatusView,
  LoopSteps,
  WaitApproval,
} from './loop-types.js';

const MAX_RUNS = 30;

interface ActiveRun {
  readonly runId: string;
  readonly controller: AbortController;
  readonly steps: LoopSteps;
  readonly done: Promise<void>;
}

interface PendingWait {
  readonly ids: readonly string[];
  readonly outcomes: Record<string, ApprovalOutcome>;
  resolve(outcomes: Record<string, ApprovalOutcome> | null): void;
}

export function createLoopManager(deps: LoopDeps): LoopManager {
  const now = deps.now ?? (() => new Date().toISOString());
  // 重启恢复：上次没走到终点的运行标 interrupted，不自动续跑
  const runs: LoopRun[] = readLoopRuns(deps.config).slice(-MAX_RUNS);
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    if (r === undefined || r.status === 'done') continue;
    const fixed: LoopRun = {
      ...r,
      status: 'done',
      stopReason: 'interrupted',
      finishedAt: now(),
      lastError: '服务重启中断了这个闭环（不自动续跑；资产/报告/账本已在盘上）',
    };
    runs[i] = fixed;
    writeLoopRun(deps.config, fixed);
  }

  let active: ActiveRun | null = null;
  let pendingWait: PendingWait | null = null;
  let closed = false;

  const persist = (run: LoopRun): void => {
    const i = runs.findIndex((r) => r.id === run.id);
    if (i >= 0) runs[i] = run;
    else runs.push(run);
    writeLoopRun(deps.config, run);
  };
  const findActiveRun = (): LoopRun | undefined =>
    active === null ? undefined : runs.find((r) => r.id === active?.runId);

  const waitApproval: WaitApproval = (ids, signal) => {
    if (signal.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const settle = (outcomes: Record<string, ApprovalOutcome> | null): void => {
        signal.removeEventListener('abort', onAbort);
        resolve(outcomes);
      };
      const onAbort = (): void => {
        if (pendingWait === null) return;
        pendingWait = null;
        settle(null);
      };
      pendingWait = {
        ids,
        outcomes: {},
        resolve: (outcomes) => {
          pendingWait = null;
          settle(outcomes);
        },
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  };

  const status = (): LoopStatusView => {
    const sorted = [...runs].sort(
      (a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id),
    );
    const current = findActiveRun();
    return {
      active: current !== undefined,
      run: current ?? sorted[0] ?? null,
      runs: sorted.slice(0, 20),
    };
  };

  const get = (id: string): LoopRun | null => runs.find((r) => r.id === id) ?? null;

  const start = (raw: Record<string, unknown>, requestedBy: string): LoopRun => {
    if (closed) throw new HarnessError('control.conflict', '服务正在关闭，不能再启动在线闭环');
    const params = normalizeLoopParams(raw);
    if (findActiveRun() !== undefined) {
      throw new HarnessError('control.conflict', '已有在线闭环在运行 —— 等它结束或先停止');
    }
    const lockState = readWorkerLock(deps.config);
    if (lockState?.alive) {
      throw new HarnessError(
        'control.conflict',
        `工作区正被另一个进程占用（${lockState.lock.command ?? '未知命令'}，pid ${lockState.lock.pid}）：` +
          `${lockState.reason}。等它结束后再启动在线闭环`,
      );
    }
    const id = `loop-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const run: LoopRun = {
      id,
      startedAt: now(),
      requestedBy,
      status: 'running',
      params,
      rounds: 0,
      acceptedRounds: 0,
      costUsd: 0,
      costKnown: true,
      stages: [],
    };
    persist(run);
    const controller = new AbortController();
    const steps = deps.steps(requestedBy);
    const done = runLoop(deps, steps, controller.signal, run, persist, waitApproval)
      .then((final) => {
        const latest = runs.find((r) => r.id === final.id);
        if (latest !== undefined && latest.status !== 'done') {
          persist({ ...latest, status: 'done', stopReason: 'interrupted', finishedAt: now() });
        }
      })
      .catch((e: unknown) => {
        const latest = runs.find((r) => r.id === id) ?? run;
        persist({
          ...latest,
          status: 'done',
          stopReason: 'error',
          finishedAt: now(),
          lastError: e instanceof Error ? e.message : String(e),
        });
      })
      .finally(() => {
        if (active?.runId === id) active = null;
      });
    active = { runId: id, controller, steps, done };
    return run;
  };

  const stop = (): LoopRun => {
    const run = findActiveRun();
    if (active === null || run === undefined) {
      throw new HarnessError('control.conflict', '当前没有在线闭环在跑');
    }
    active.controller.abort('cancelled');
    if (pendingWait !== null) {
      const w = pendingWait;
      pendingWait = null;
      w.resolve(null);
    }
    active.steps.cancelCurrent();
    return run;
  };

  const approvalResolved = (id: string, outcome: ApprovalOutcome): void => {
    const w = pendingWait;
    if (w === null || !w.ids.includes(id) || w.outcomes[id] !== undefined) return;
    w.outcomes[id] = outcome;
    if (w.ids.every((x) => w.outcomes[x] !== undefined)) {
      w.resolve({ ...w.outcomes });
    }
  };

  const close = async (): Promise<void> => {
    closed = true;
    const a = active;
    if (a === null) return;
    a.controller.abort('server_closed');
    if (pendingWait !== null) {
      const w = pendingWait;
      pendingWait = null;
      w.resolve(null);
    }
    a.steps.cancelCurrent();
    // 不无限等：底层 runner 若忽略 abort，服务关闭也不能被一个闭环拖死
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      a.done,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 2000);
        timer.unref?.();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
  };

  return { status, get, start, stop, approvalResolved, close };
}
