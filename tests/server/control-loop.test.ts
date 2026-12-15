import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { scriptedClient } from '@migor/agentia';
import { call, login, makeProject, serve, waitFor } from './control-helpers.ts';

/** 在线闭环 HTTP 面：就绪度 / 参数校验 / 启动→持队列→停止 / 权限与 CSRF / 审计 */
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

interface LoopBody {
  readonly active: boolean;
  readonly run: null | {
    readonly id: string;
    readonly status: string;
    readonly stopReason?: string;
    readonly stages: readonly { readonly kind: string; readonly status: string }[];
  };
  readonly readiness: {
    readonly calibration: null | {
      readonly entries: number;
      readonly minEntries: number;
      readonly ready: boolean;
    };
    readonly latestReport: unknown;
    readonly pendingApprovals: number;
    readonly workerRunning: boolean;
  };
}

interface JobBody {
  readonly job: { readonly id: string; readonly kind: string; readonly status: string };
}

describe('操作面 /api/loop', () => {
  it('就绪度读数 / 参数校验 / 启动后占队列并可停止 / 审计 loop.start 与 loop.stop', async () => {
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
    const s = await serve(makeProject(), { client });
    try {
      const view = await call(s.base, 'GET', '/api/loop');
      assert.equal(view.status, 200);
      const v = view.body as unknown as LoopBody;
      assert.equal(v.active, false);
      assert.equal(v.run, null);
      assert.equal(v.readiness.pendingApprovals, 0);
      assert.equal(v.readiness.latestReport, null);
      assert.equal(v.readiness.workerRunning, false);
      assert.equal(v.readiness.calibration?.entries, 0);
      assert.equal(v.readiness.calibration?.ready, false);
      assert.equal(typeof v.readiness.calibration?.minEntries, 'number');

      for (const body of [{ bogus: 1 }, { maxRounds: 0 }, { requireApproval: 'l9' }]) {
        const bad = await call(s.base, 'POST', '/api/loop', { body });
        assert.equal(bad.status, 400, JSON.stringify(body));
        assert.equal(bad.body.code, 'control.invalid');
      }

      const started = await call(s.base, 'POST', '/api/loop', {
        body: { maxRounds: 1, everySec: 0, baseline: true, verifyAfterAccept: true },
      });
      assert.equal(started.status, 200);
      const run = (started.body as { run: { id: string; status: string } }).run;
      assert.equal(run.status, 'running');

      // 基线评测进入任务队列（同一个 JobManager），闭环停在等它
      await waitFor(
        async () => (await call(s.base, 'GET', '/api/jobs?limit=5')).body,
        (b) => {
          const jobs = (b as unknown as { jobs: JobBody['job'][] }).jobs;
          return jobs.some(
            (j) => j.kind === 'eval' && (j.status === 'queued' || j.status === 'running'),
          );
        },
      );
      const live = (await call(s.base, 'GET', '/api/loop')).body as unknown as LoopBody;
      assert.equal(live.active, true);
      assert.equal(live.run?.id, run.id);
      assert.ok(live.run?.stages.some((x) => x.kind === 'baseline'));

      const detail = await call(s.base, 'GET', `/api/loop/${encodeURIComponent(run.id)}`);
      assert.equal(detail.status, 200);
      const dv = detail.body as unknown as {
        run: { id: string; stages: { kind: string }[] };
        approvals: unknown[];
      };
      assert.equal(dv.run.id, run.id);
      assert.deepEqual(dv.approvals, []);

      const missing = await call(s.base, 'GET', '/api/loop/loop-nope');
      assert.equal(missing.status, 404);
      assert.equal(missing.body.code, 'control.not_found');

      const dup = await call(s.base, 'POST', '/api/loop', { body: { maxRounds: 1 } });
      assert.equal(dup.status, 409);
      assert.equal(dup.body.code, 'control.conflict');

      const stopped = await call(s.base, 'POST', '/api/loop/stop', { body: {} });
      assert.equal(stopped.status, 200);
      assert.equal(stopped.body.stopped, run.id);
      release();
      const done = await waitFor(
        async () => (await call(s.base, 'GET', '/api/loop')).body as unknown as LoopBody,
        (b) => b.active === false && b.run?.status === 'done',
      );
      assert.equal(done.run?.stopReason, 'cancelled');

      const audit = (await call(s.base, 'GET', '/api/audit?limit=20')).body as unknown as {
        entries: Array<{ action: string; target?: string }>;
      };
      assert.ok(audit.entries.some((e) => e.action === 'loop.start' && e.target === run.id));
      assert.ok(audit.entries.some((e) => e.action === 'loop.stop' && e.target === run.id));

      const again = await call(s.base, 'POST', '/api/loop/stop', { body: {} });
      assert.equal(again.status, 409);
    } finally {
      release();
      await s.close();
    }
  });

  it('权限：未登录 401；viewer 可读不可启；operator 启动缺 CSRF 403；非法参数 400', async () => {
    const env = { viewer: 'HARNESS_LOOP_VIEWER', operator: 'HARNESS_LOOP_OPERATOR' };
    process.env[env.viewer] = 'tok-loop-viewer';
    process.env[env.operator] = 'tok-loop-operator';
    const root = makeProject({
      server: {
        users: [
          { name: 'vic', role: 'viewer', tokenEnv: env.viewer },
          { name: 'oli', role: 'operator', tokenEnv: env.operator },
        ],
      },
    });
    const s = await serve(root);
    try {
      const denied = await call(s.base, 'GET', '/api/loop');
      assert.equal(denied.status, 401);
      assert.equal(denied.body.code, 'control.unauthorized');

      const viewer = await login(s.base, 'tok-loop-viewer');
      const readable = await call(s.base, 'GET', '/api/loop', { cookie: viewer.cookie });
      assert.equal(readable.status, 200);
      const forbidden = await call(s.base, 'POST', '/api/loop', {
        cookie: viewer.cookie,
        csrf: viewer.csrf,
        body: { maxRounds: 1 },
      });
      assert.equal(forbidden.status, 403);
      assert.equal(forbidden.body.code, 'control.forbidden');

      const op = await login(s.base, 'tok-loop-operator');
      const noCsrf = await call(s.base, 'POST', '/api/loop', {
        cookie: op.cookie,
        body: { maxRounds: 1 },
      });
      assert.equal(noCsrf.status, 403);
      assert.equal(noCsrf.body.code, 'control.forbidden');
      const invalid = await call(s.base, 'POST', '/api/loop', {
        cookie: op.cookie,
        csrf: op.csrf,
        body: { bogus: 1 },
      });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.code, 'control.invalid');
      const okView = await call(s.base, 'GET', '/api/loop', { cookie: op.cookie });
      assert.equal(okView.status, 200);
    } finally {
      await s.close();
      delete process.env[env.viewer];
      delete process.env[env.operator];
    }
  });
});
