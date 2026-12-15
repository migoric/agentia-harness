import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scriptedClient } from '@migor/agentia';
import { call, makeProject, serve, waitFor } from './control-helpers.ts';

/** 操作面任务队列：参数白名单 / eval 真跑 / 队列满与同类型冲突 / 取消 / 锁互斥 */
const USAGE = {
  input_tokens: 10,
  output_tokens: 5,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
};

function endTurn(text: string) {
  return {
    id: 'm',
    model: 'claude-opus-5',
    stop_reason: 'end_turn',
    usage: USAGE,
    content: [{ type: 'text', text }],
  };
}

type JobBody = {
  job: {
    id: string;
    kind: string;
    status: string;
    progress: { stage: string; message: string };
    result?: { ok: boolean; summary: Record<string, unknown> };
    error?: { code: string; message: string };
  };
};

describe('操作面 /api/jobs', () => {
  it('POST 参数校验：未知类型/未知键/非法取值给 400；缺 kind 也给 400', async () => {
    const s = await serve(makeProject());
    try {
      const bad: Array<[Record<string, unknown>, RegExp]> = [
        [{}, /kind/],
        [{ kind: 'nope', params: {} }, /未知任务类型/],
        [{ kind: 'eval', params: [] }, /params 必须是对象/],
        [{ kind: 'eval', params: { bogus: 1 } }, /不认识 "bogus"/],
        [{ kind: 'eval', params: { only: [1] } }, /only/],
        [{ kind: 'rsi', params: { rounds: 0 } }, /rounds/],
        [{ kind: 'rsi', params: { knobs: 'L9' } }, /knobs/],
        [{ kind: 'regress', params: { revert: 'yes' } }, /revert/],
        [{ kind: 'draft', params: {} }, /cases/],
        [{ kind: 'draft', params: { cases: ['a'], unknown: true } }, /不认识 "unknown"/],
      ];
      for (const [body, pattern] of bad) {
        const r = await call(s.base, 'POST', '/api/jobs', { body });
        assert.equal(r.status, 400, `${JSON.stringify(body)} 期望 400，收到 ${r.status}`);
        assert.equal(r.body.code, 'control.invalid');
        assert.match(String(r.body.error), pattern);
      }
      const miss = await call(s.base, 'GET', '/api/jobs/no-such-id');
      assert.equal(miss.status, 404);
      assert.equal(miss.body.code, 'control.not_found');
    } finally {
      await s.close();
    }
  });

  it('eval 任务：真跑一条用例 → succeeded；报告落盘；列表与取消终态任务', async () => {
    const root = makeProject();
    const s = await serve(root, { client: scriptedClient([endTurn('hello 世界')]) });
    try {
      const started = await call(s.base, 'POST', '/api/jobs', {
        body: { kind: 'eval', params: { only: ['a'], noHistory: true } },
      });
      assert.equal(started.status, 200);
      const job = (started.body as JobBody).job;
      assert.equal(job.kind, 'eval');
      assert.ok(['queued', 'running'].includes(job.status));

      const done = await waitFor(
        async () => (await call(s.base, 'GET', `/api/jobs/${job.id}`)).body as JobBody,
        (v) => !['queued', 'running'].includes(v.job.status),
      );
      assert.equal(done.job.status, 'succeeded', JSON.stringify(done.job.error));
      assert.equal(done.job.result?.ok, true);
      assert.equal(done.job.result?.summary.total, 1);
      assert.equal(done.job.result?.summary.passed, 1);
      const report = String(done.job.result?.summary.report);
      assert.ok(existsSync(join(root, '.workspace', 'reports', report)), '报告应写到 reports/');

      const list = await call(s.base, 'GET', '/api/jobs?limit=5');
      assert.equal(list.status, 200);
      const jobs = list.body.jobs as Array<{ id: string }>;
      assert.ok(jobs.some((j) => j.id === job.id));

      const cancelDone = await call(s.base, 'POST', `/api/jobs/${job.id}/cancel`, { body: {} });
      assert.equal(cancelDone.status, 409);
      assert.equal(cancelDone.body.code, 'control.conflict');
    } finally {
      await s.close();
    }
  });

  it('队列满 409（与 /v1/run 共享同一条串行队列）', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const client = scriptedClient([
      async () => {
        await gate;
        return endTurn('hello');
      },
    ]);
    const s = await serve(makeProject(), { client, maxQueue: 1 });
    try {
      const running = fetch(`${s.base}/v1/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ task: '占住队列' }),
      });
      for (let i = 0; i < 100; i++) {
        const h = await call(s.base, 'GET', '/health');
        if (h.body.queued === 1) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      const full = await call(s.base, 'POST', '/api/jobs', {
        body: { kind: 'eval', params: { only: ['a'], noHistory: true } },
      });
      assert.equal(full.status, 409);
      assert.equal(full.body.code, 'control.conflict');
      assert.match(String(full.body.error), /队列已满/);
      release();
      const r = await running;
      assert.equal(r.status, 200);
    } finally {
      release();
      await s.close();
    }
  });

  it('同类型任务进行中再提交 409；排队中的任务可取消', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const client = scriptedClient([
      async () => {
        await gate;
        return endTurn('hello');
      },
    ]);
    const s = await serve(makeProject(), { client, maxQueue: 2 });
    try {
      // 占满一个槽：一个在飞的 /v1/run（不取 RSI 锁）；后面排队的 job 还没拿到锁
      const running = fetch(`${s.base}/v1/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ task: '占住队列' }),
      });
      for (let i = 0; i < 100; i++) {
        const h = await call(s.base, 'GET', '/health');
        if (h.body.queued === 1) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      const first = await call(s.base, 'POST', '/api/jobs', {
        body: { kind: 'eval', params: { only: ['a'], noHistory: true } },
      });
      assert.equal(first.status, 200);
      const job = (first.body as JobBody).job;
      assert.equal(job.status, 'queued');

      const sameKind = await call(s.base, 'POST', '/api/jobs', {
        body: { kind: 'eval', params: { only: ['a'], noHistory: true } },
      });
      assert.equal(sameKind.status, 409);
      assert.equal(sameKind.body.code, 'control.conflict');
      assert.match(String(sameKind.body.error), /同类型/);

      const cancel = await call(s.base, 'POST', `/api/jobs/${job.id}/cancel`, { body: {} });
      assert.equal(cancel.status, 200);
      const cancelled = ((cancel.body as JobBody).job ?? {}) as JobBody['job'];
      assert.equal(cancelled.status, 'cancelled');
      assert.equal(cancelled.error?.code, 'job.cancelled');

      release();
      assert.equal((await running).status, 200);
      // 取消的任务没有真的跑：没有新报告写出
      const detail = await call(s.base, 'GET', `/api/jobs/${job.id}`);
      assert.equal((detail.body as JobBody).job.status, 'cancelled');
    } finally {
      release();
      await s.close();
    }
  });

  it('工作区被别的进程持锁 ⇒ 提交前 409；失败任务带 error 码', async () => {
    const root = makeProject();
    const lockDir = join(root, '.workspace', 'rsi');
    mkdirSync(lockDir, { recursive: true });
    const lockPath = join(lockDir, 'worker.lock');
    writeFileSync(
      lockPath,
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
    const s = await serve(root, { client: scriptedClient([]) });
    try {
      const blocked = await call(s.base, 'POST', '/api/jobs', {
        body: { kind: 'eval', params: { only: ['a'] } },
      });
      assert.equal(blocked.status, 409);
      assert.equal(blocked.body.code, 'control.conflict');
      assert.match(String(blocked.body.error), /rsi --watch/);

      // 锁释放后：不存在的用例 → 任务进入 failed，错误码保留
      writeFileSync(lockPath, '{}', 'utf8');
      const started = await call(s.base, 'POST', '/api/jobs', {
        body: { kind: 'eval', params: { only: ['missing'] } },
      });
      assert.equal(started.status, 200);
      const job = (started.body as JobBody).job;
      const done = await waitFor(
        async () => (await call(s.base, 'GET', `/api/jobs/${job.id}`)).body as JobBody,
        (v) => !['queued', 'running'].includes(v.job.status),
      );
      assert.equal(done.job.status, 'failed');
      assert.ok(
        typeof done.job.error?.code === 'string' && done.job.error.code !== '',
        '失败任务应带错误码',
      );
    } finally {
      await s.close();
    }
  });
});
