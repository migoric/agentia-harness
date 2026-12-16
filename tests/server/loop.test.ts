import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { type HarnessConfig, loadConfig } from '../../src/config/index.ts';
import { HarnessError } from '../../src/errors.ts';
import { createLoopManager } from '../../src/server/control/loop.ts';
import { normalizeLoopParams } from '../../src/server/control/loop-params.ts';
import { loopRunsDir, writeLoopRun } from '../../src/server/control/loop-store.ts';
import type {
  LoopDeps,
  LoopRun,
  LoopSteps,
  StepResult,
} from '../../src/server/control/loop-types.ts';
import { makeProject, waitFor } from './control-helpers.ts';

/**
 * 在线闭环调度（不调模型）：用假 steps 验证「基线 → RSI → 待批 → 验证」的串联、
 * 停止条件、持久化与重启标记。真的 job 执行由 control-loop.test.ts 用 HTTP 覆盖。
 */
function evalResult(
  n: { readonly report?: string; readonly passRate?: number; readonly costUsd?: number } = {},
): StepResult {
  const report = n.report ?? 'r.json';
  return {
    jobId: `job-e-${report}`,
    summary: {
      report,
      passRate: n.passRate ?? 0.5,
      passed: 1,
      total: 2,
      costUsd: n.costUsd ?? 0.1,
      costKnown: true,
    },
    cancelled: false,
  };
}

function rsiResult(
  n: {
    readonly accepted?: number;
    readonly stopReason?: string;
    readonly costUsd?: number;
    readonly cycleId?: string;
  } = {},
): StepResult {
  return {
    jobId: 'job-r',
    summary: {
      acceptedRounds: n.accepted ?? 1,
      stopReason: n.stopReason ?? 'rounds',
      costUsd: n.costUsd ?? 0.2,
      costKnown: true,
      cycles: [n.cycleId ?? 'cyc-1'],
      rounds: 1,
    },
    cancelled: false,
  };
}

interface Plan {
  readonly eval?: (n: number) => StepResult;
  readonly rsi?: (n: number) => StepResult;
  readonly rollback?: (n: number) => StepResult;
  readonly pending?: Set<string>;
}

interface Harness {
  readonly root: string;
  readonly config: HarnessConfig;
  readonly deps: LoopDeps;
  readonly manager: ReturnType<typeof createLoopManager>;
  readonly calls: Array<{ kind: 'eval' | 'rsi' | 'rollback'; params: Record<string, unknown> }>;
  readonly pending: Set<string>;
  readonly cancelCalls: () => number;
}

function setup(plan: Plan = {}): Harness {
  const root = makeProject();
  const config = loadConfig(root);
  const calls: Array<{
    kind: 'eval' | 'rsi' | 'rollback';
    params: Record<string, unknown>;
  }> = [];
  const pending = plan.pending ?? new Set<string>();
  let evalN = 0;
  let rsiN = 0;
  let rollbackN = 0;
  let cancels = 0;
  const steps: LoopSteps = {
    eval: async (params) => {
      calls.push({ kind: 'eval', params });
      evalN += 1;
      return plan.eval !== undefined
        ? plan.eval(evalN)
        : evalResult({ report: `r${evalN}.json`, passRate: 0.5 });
    },
    rsi: async (params) => {
      calls.push({ kind: 'rsi', params });
      rsiN += 1;
      return plan.rsi !== undefined ? plan.rsi(rsiN) : rsiResult();
    },
    rollback: async (params) => {
      calls.push({ kind: 'rollback', params });
      rollbackN += 1;
      return plan.rollback !== undefined
        ? plan.rollback(rollbackN)
        : { jobId: 'job-rb', summary: { reverted: 'p-1', action: 'rollback' }, cancelled: false };
    },
    cancelCurrent: () => {
      cancels += 1;
    },
  };
  const deps: LoopDeps = {
    config,
    steps: () => steps,
    listPending: () => [...pending],
    sleep: async () => undefined,
  };
  return {
    root,
    config,
    deps,
    manager: createLoopManager(deps),
    calls,
    pending,
    cancelCalls: () => cancels,
  };
}

describe('在线闭环 / 参数', () => {
  it('缺省值与边界：持续模式缺省 60s、有限轮数缺省 0；未知键与非法值给 control.invalid', () => {
    const cont = normalizeLoopParams({});
    assert.equal(cont.maxRounds, undefined);
    assert.equal(cont.everySec, 60);
    assert.equal(cont.baseline, true);
    assert.equal(cont.verifyAfterAccept, true);
    const finite = normalizeLoopParams({ maxRounds: 2, requireApproval: 'l2', knobs: 'l1' });
    assert.equal(finite.maxRounds, 2);
    assert.equal(finite.everySec, 0);
    assert.equal(finite.requireApproval, 'l2');
    assert.equal(finite.knobs, 'l1');
    assert.equal(finite.remote, undefined);
    assert.equal(finite.autoRollback, true, '自动回滚缺省开');
    const rem = normalizeLoopParams({
      remote: { variant: 'shadow', url: 'http://svc/' },
      autoRollback: false,
    });
    assert.deepEqual(rem.remote, { variant: 'shadow', url: 'http://svc' });
    assert.equal(rem.autoRollback, false);
    assert.equal(normalizeLoopParams({ remote: true }).remote?.variant, undefined);
    assert.equal(normalizeLoopParams({ remote: false }).remote, undefined);
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ bogus: 1 }, /不认识 "bogus"/],
      [{ maxRounds: 0 }, /maxRounds/],
      [{ everySec: -1 }, /everySec/],
      [{ budgetUsd: 0 }, /budgetUsd/],
      [{ requireApproval: 'l9' }, /requireApproval/],
      [{ requireApproval: 2 }, /requireApproval/],
      [{ knobs: 'l0' }, /knobs/],
      [{ baseline: 'yes' }, /baseline/],
      [{ agent: '' }, /agent/],
      [{ judge: 1 }, /judge/],
      [{ remote: { bogus: 1 } }, /remote 里不认识 "bogus"/],
      [{ remote: { variant: 'bad slot' } }, /remote\.variant/],
      [{ remote: 'ftp://svc' }, /remote 地址/],
      [{ autoRollback: 'yes' }, /autoRollback/],
    ];
    for (const [raw, pattern] of bad) {
      assert.throws(
        () => normalizeLoopParams(raw),
        (e: unknown) =>
          e instanceof HarnessError && e.code === 'control.invalid' && pattern.test(e.message),
        JSON.stringify(raw),
      );
    }
  });
});

describe('在线闭环 / 执行', () => {
  it('基线 → RSI → 采纳后验证 → 下一轮：跑满 maxRounds 并写进运行记录', async () => {
    const t = setup();
    const started = t.manager.start({ maxRounds: 2, everySec: 0 }, 'ann');
    assert.equal(started.status, 'running');
    assert.equal(started.requestedBy, 'ann');
    const done = await waitFor(
      async () => t.manager.status(),
      (s) => s.run?.status === 'done',
    );
    const run = done.run;
    assert.ok(run !== null);
    assert.equal(run.stopReason, 'max_rounds');
    assert.equal(run.rounds, 2);
    assert.equal(run.acceptedRounds, 2);
    assert.deepEqual(
      run.stages.map((s) => s.kind),
      ['baseline', 'baseline', 'rsi', 'verify', 'verify', 'rsi', 'verify', 'verify'],
    );
    assert.equal(t.calls.filter((c) => c.kind === 'eval').length, 3);
    assert.equal(t.calls.filter((c) => c.kind === 'rsi').length, 2);
    assert.equal(t.calls[1]?.params.rounds, 1, '每轮 RSI 只跑 1 轮（闭环控制轮数）');
    const verify = run.stages.find((s) => s.kind === 'verify' && s.passRate !== undefined);
    assert.equal(verify?.passRate, 0.5);
    assert.equal(verify?.deltaPassRate, 0);
    assert.equal(run.baselineReport, run.stages.at(-1)?.report);
    assert.equal(run.costUsd, 0.7);
    assert.equal(done.active, false);
    const file = join(loopRunsDir(t.config), `${run.id}.json`);
    assert.ok(existsSync(file), '运行记录应落盘');
    // 新管理器（模拟重启后）读回同一份记录
    const again = createLoopManager(t.deps);
    const back = again.status().runs.find((r) => r.id === run.id);
    assert.equal(back?.stopReason, 'max_rounds');
    assert.equal(back?.stages.length, 8);
  });

  it('待批：停在 awaiting_approval，批准后跑采纳后验证并对照基线；全部拒绝则 approval_rejected', async () => {
    const pending = new Set<string>();
    let cycles = 0;
    const t = setup({
      pending,
      rsi: () => {
        cycles += 1;
        pending.add(`p-${cycles}`);
        return rsiResult({ accepted: 0, stopReason: 'rounds' });
      },
      eval: (n) => evalResult({ report: `r${n}.json`, passRate: n === 1 ? 0.5 : 0.75 }),
    });
    t.manager.start({ maxRounds: 1, everySec: 0 }, 'ada');
    const waiting = await waitFor(
      async () => t.manager.status(),
      (s) => s.run?.status === 'awaiting_approval',
    );
    assert.deepEqual(waiting.run?.pendingIds, ['p-1']);
    assert.equal(waiting.active, true);
    assert.equal(t.calls.filter((c) => c.kind === 'eval').length, 1, '等审批期间不跑验证评测');
    // 未解决全部待批前不推进
    t.manager.approvalResolved('unknown-id', 'accepted');
    assert.equal(t.manager.status().run?.status, 'awaiting_approval');
    t.manager.approvalResolved('p-1', 'accepted');
    const done = await waitFor(
      async () => t.manager.status(),
      (s) => s.run?.status === 'done',
    );
    assert.equal(done.run?.stopReason, 'max_rounds');
    assert.equal(done.run?.acceptedRounds, 1);
    assert.deepEqual(
      done.run?.stages.map((s) => s.kind),
      ['baseline', 'baseline', 'rsi', 'approval', 'approval', 'verify', 'verify'],
    );
    const verify = done.run?.stages.at(-1);
    assert.equal(verify?.passRate, 0.75);
    assert.equal(verify?.deltaPassRate, 0.25);

    const pending2 = new Set<string>();
    const t2 = setup({
      pending: pending2,
      rsi: () => {
        pending2.add('p-reject');
        return rsiResult({ accepted: 0, stopReason: 'rounds' });
      },
    });
    t2.manager.start({ maxRounds: 1, everySec: 0, baseline: false }, 'ada');
    await waitFor(
      async () => t2.manager.status(),
      (s) => s.run?.status === 'awaiting_approval',
    );
    t2.manager.approvalResolved('p-reject', 'rejected');
    const rejected = await waitFor(
      async () => t2.manager.status(),
      (s) => s.run?.status === 'done',
    );
    assert.equal(rejected.run?.stopReason, 'approval_rejected');
    assert.equal(rejected.run?.acceptedRounds, 0);
    assert.equal(t2.calls.filter((c) => c.kind === 'eval').length, 0, '拒绝后不跑验证评测');
  });

  it('停止条件：no_failures 收尾 / 连续无进展停 / 预算闸在开下一轮前拦住', async () => {
    const none = setup({ rsi: () => rsiResult({ accepted: 0, stopReason: 'no_failures' }) });
    none.manager.start({ maxRounds: 5, everySec: 0, baseline: false }, 'o');
    const dNone = await waitFor(
      async () => none.manager.status(),
      (s) => s.run?.status === 'done',
    );
    assert.equal(dNone.run?.stopReason, 'no_failures');
    assert.equal(none.calls.filter((c) => c.kind === 'rsi').length, 1);

    const stall = setup({ rsi: () => rsiResult({ accepted: 0, stopReason: 'rounds' }) });
    stall.manager.start({ maxRounds: 5, everySec: 0, baseline: false }, 'o');
    const dStall = await waitFor(
      async () => stall.manager.status(),
      (s) => s.run?.status === 'done',
    );
    assert.equal(dStall.run?.stopReason, 'no_progress');
    assert.equal(stall.calls.filter((c) => c.kind === 'rsi').length, 2);

    const budget = setup({
      rsi: () => rsiResult({ accepted: 1, costUsd: 0.2 }),
      eval: (n) => evalResult({ report: `r${n}.json`, costUsd: 0.1 }),
    });
    budget.manager.start({ budgetUsd: 0.2, everySec: 0 }, 'o'); // 持续模式，靠预算停
    const dBudget = await waitFor(
      async () => budget.manager.status(),
      (s) => s.run?.status === 'done',
    );
    assert.equal(dBudget.run?.stopReason, 'budget');
    assert.equal(dBudget.run?.rounds, 1);
    assert.equal(budget.calls.filter((c) => c.kind === 'rsi').length, 1);
    const firstRsi = budget.calls.find((c) => c.kind === 'rsi');
    assert.equal(typeof firstRsi?.params.maxCostUsd, 'number');
  });

  it('验证回归自动回滚：调 rollback 步骤 → 阶段 rollback/ok → stopReason rolled_back', async () => {
    const t = setup({
      eval: (n) => evalResult({ report: `r${n}.json`, passRate: n === 1 ? 0.75 : 0.5 }),
      rollback: () => ({
        jobId: 'job-rb',
        summary: { reverted: 'p-7', action: 'rollback' },
        cancelled: false,
      }),
    });
    t.manager.start({ maxRounds: 3, everySec: 0, remote: { variant: 'shadow' } }, 'ada');
    const done = await waitFor(
      async () => t.manager.status(),
      (s) => s.run?.status === 'done',
    );
    assert.equal(done.run?.stopReason, 'rolled_back');
    assert.equal(done.run?.rounds, 1, '回滚后不再开下一轮');
    assert.deepEqual(
      t.calls.map((c) => c.kind),
      ['eval', 'rsi', 'eval', 'rollback'],
    );
    assert.deepEqual(t.calls[0]?.params.remote, { variant: 'shadow' }, '闭环 eval 也带 remote');
    assert.deepEqual(t.calls[1]?.params.remote, { variant: 'shadow' }, '闭环 rsi 也带 remote');
    assert.deepEqual(
      t.calls[3]?.params,
      { action: 'rollback', remote: { variant: 'shadow' } },
      '回滚参数只带 action 与 remote',
    );
    const stages = done.run?.stages ?? [];
    assert.deepEqual(
      stages.map((s) => `${s.kind}:${s.status}`),
      ['baseline:info', 'baseline:info', 'rsi:ok', 'verify:info', 'verify:failed', 'rollback:ok'],
    );
    const verify = stages.filter((s) => s.kind === 'verify').at(-1);
    assert.equal(verify?.deltaPassRate, -0.25);
    const rb = stages.at(-1);
    assert.match(rb?.message ?? '', /25\.0pt/);
    assert.match(rb?.message ?? '', /p-7/);
    assert.equal(rb?.jobId, 'job-rb');
  });

  it('autoRollback=false 时验证回归只记 failed 证据，不调 rollback', async () => {
    const t = setup({
      eval: (n) => evalResult({ report: `r${n}.json`, passRate: n === 1 ? 0.75 : 0.5 }),
    });
    t.manager.start({ maxRounds: 1, everySec: 0, autoRollback: false }, 'ada');
    const done = await waitFor(
      async () => t.manager.status(),
      (s) => s.run?.status === 'done',
    );
    assert.equal(done.run?.stopReason, 'max_rounds');
    assert.equal(t.calls.filter((c) => c.kind === 'rollback').length, 0);
    const verify = done.run?.stages.filter((s) => s.kind === 'verify').at(-1);
    assert.equal(verify?.status, 'failed');
  });

  it('回滚失败不假装成功：stopReason error 且阶段 rollback/failed；没有回滚步骤也如实报错', async () => {
    const t = setup({
      eval: (n) => evalResult({ report: `r${n}.json`, passRate: n === 1 ? 0.75 : 0.5 }),
      rollback: () => ({
        jobId: 'job-rb',
        summary: {},
        error: { code: 'remote.down', message: '远端不可达' },
        cancelled: false,
      }),
    });
    t.manager.start({ maxRounds: 2, everySec: 0 }, 'ada');
    const done = await waitFor(
      async () => t.manager.status(),
      (s) => s.run?.status === 'done',
    );
    assert.equal(done.run?.stopReason, 'error');
    assert.match(done.run?.lastError ?? '', /自动回滚失败/);
    assert.match(done.run?.lastError ?? '', /远端不可达/);
    const rb = done.run?.stages.at(-1);
    assert.equal(rb?.kind, 'rollback');
    assert.equal(rb?.status, 'failed');

    const t2 = setup({ eval: (n) => evalResult({ report: `r${n}.json`, passRate: 0.5 }) });
    let evalN = 0;
    const noRb = createLoopManager({
      ...t2.deps,
      steps: () => ({
        eval: async () => {
          evalN += 1;
          return evalResult({ report: `r${evalN}.json`, passRate: evalN === 1 ? 0.75 : 0.5 });
        },
        rsi: async () => rsiResult(),
        cancelCurrent: () => undefined,
      }),
    });
    noRb.start({ maxRounds: 2, everySec: 0 }, 'ada');
    const bad = await waitFor(
      async () => noRb.status(),
      (s) => s.run?.status === 'done',
    );
    assert.equal(bad.run?.stopReason, 'error');
    assert.match(bad.run?.lastError ?? '', /没有 rollback 步骤/);
    assert.equal(bad.run?.stages.at(-1)?.kind, 'rollback');
    assert.equal(bad.run?.stages.at(-1)?.status, 'failed');
  });

  it('停止与冲突：等审批时可停 → cancelled；运行中不能重复启动；持锁时不能启动', async () => {
    const pending = new Set<string>();
    const t = setup({
      pending,
      rsi: () => {
        pending.add('p-1');
        return rsiResult({ accepted: 0, stopReason: 'rounds' });
      },
    });
    t.manager.start({ maxRounds: 1, everySec: 0 }, 'ada');
    await waitFor(
      async () => t.manager.status(),
      (s) => s.run?.status === 'awaiting_approval',
    );
    assert.throws(
      () => t.manager.start({ maxRounds: 1 }, 'ann'),
      (e: unknown) => e instanceof HarnessError && e.code === 'control.conflict',
    );
    t.manager.stop();
    assert.ok(t.cancelCalls() >= 1);
    const done = await waitFor(
      async () => t.manager.status(),
      (s) => s.run?.status === 'done',
    );
    assert.equal(done.run?.stopReason, 'cancelled');
    assert.throws(
      () => t.manager.stop(),
      (e: unknown) => e instanceof HarnessError && e.code === 'control.conflict',
    );

    const locked = setup();
    const dir = join(locked.root, '.workspace', 'rsi');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'worker.lock'),
      JSON.stringify({
        pid: process.pid,
        host: 'test-host',
        startedAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
        rounds: 0,
        command: 'rsi --watch',
      }),
      'utf8',
    );
    assert.throws(
      () => locked.manager.start({ maxRounds: 1 }, 'o'),
      (e: unknown) =>
        e instanceof HarnessError && e.code === 'control.conflict' && /rsi --watch/.test(e.message),
    );
  });

  it('重启把未完成的运行标 interrupted；close() 中止等待并记 server_closed', async () => {
    const t = setup();
    const stale: LoopRun = {
      id: 'loop-stale',
      startedAt: '2026-01-01T00:00:00.000Z',
      requestedBy: 'o',
      status: 'awaiting_approval',
      params: normalizeLoopParams({ maxRounds: 1 }),
      rounds: 1,
      acceptedRounds: 0,
      costUsd: 0,
      costKnown: true,
      stages: [],
    };
    writeLoopRun(t.config, stale);
    const restored = createLoopManager({ ...t.deps, steps: () => fakeSteps() });
    const hit = restored.status().runs.find((r) => r.id === 'loop-stale');
    assert.equal(hit?.status, 'done');
    assert.equal(hit?.stopReason, 'interrupted');

    const pending = new Set<string>();
    const t2 = setup({
      pending,
      rsi: () => {
        pending.add('p-1');
        return rsiResult({ accepted: 0, stopReason: 'rounds' });
      },
    });
    t2.manager.start({ maxRounds: 1, everySec: 0 }, 'o');
    await waitFor(
      async () => t2.manager.status(),
      (s) => s.run?.status === 'awaiting_approval',
    );
    await t2.manager.close();
    const after = t2.manager.status();
    assert.equal(after.run?.status, 'done');
    assert.equal(after.run?.stopReason, 'server_closed');
    assert.equal(after.active, false);
    assert.throws(
      () => t2.manager.start({ maxRounds: 1 }, 'o'),
      (e: unknown) => e instanceof HarnessError && /关闭/.test(e.message),
    );
  });
});

function fakeSteps(): LoopSteps {
  return {
    eval: async () => evalResult(),
    rsi: async () => rsiResult(),
    cancelCurrent: () => undefined,
  };
}
