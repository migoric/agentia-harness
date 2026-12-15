import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scriptedClient } from '@migor/agentia';
import { call, login, makeProject, serve, waitFor } from './control-helpers.ts';

/** 基准跑分 HTTP 面：列表/详情/发起、参数校验、取消、读侧降级、权限/CSRF、审计 */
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

interface JobBody {
  readonly job: {
    readonly id: string;
    readonly kind: string;
    readonly status: string;
    readonly result?: { readonly ok: boolean; readonly summary: Record<string, unknown> };
    readonly error?: { readonly code: string; readonly message: string };
  };
}

interface RunBody {
  readonly id: string;
  readonly status: string;
  readonly jobId?: string;
  readonly bestArm?: string;
  readonly error?: string;
  readonly results: readonly {
    readonly id: string;
    readonly status: string;
    readonly passRate: number;
    readonly report?: string;
  }[];
  readonly arms: readonly { readonly label: string }[];
}

describe('操作面 /api/benchmark', () => {
  it('列表空 → 参数校验 → 发起 job → 跑完出榜 → 详情/404 → 审计', async () => {
    const root = makeProject();
    const s = await serve(root, {
      client: scriptedClient([async () => endTurn('hello'), async () => endTurn('hello')]),
    });
    try {
      const empty = await call(s.base, 'GET', '/api/benchmark');
      assert.equal(empty.status, 200);
      assert.deepEqual(empty.body.runs, []);
      assert.deepEqual(empty.body.invalid, []);

      for (const body of [
        { bogus: 1 },
        { models: [] },
        { judge: true },
        { agents: ['main'], agent: 'main' },
        { repeat: 0 },
      ]) {
        const bad = await call(s.base, 'POST', '/api/benchmark', { body });
        assert.equal(bad.status, 400, JSON.stringify(body));
        assert.equal(bad.body.code, 'control.invalid');
      }

      const started = await call(s.base, 'POST', '/api/benchmark', {
        body: { models: ['m1', 'm2'], only: ['a'] },
      });
      assert.equal(started.status, 200);
      const job = (started.body as unknown as JobBody).job;
      assert.equal(job.kind, 'benchmark');
      assert.ok(['queued', 'running'].includes(job.status));

      const done = await waitFor(
        async () => (await call(s.base, 'GET', `/api/jobs/${job.id}`)).body as unknown as JobBody,
        (v) => !['queued', 'running'].includes(v.job.status),
      );
      assert.equal(done.job.status, 'succeeded', JSON.stringify(done.job.error));
      assert.equal(done.job.result?.ok, true);
      const summary = done.job.result?.summary ?? {};
      assert.equal(summary.arms, 2);
      assert.equal(summary.cases, 1);
      assert.equal(summary.status, 'done');
      const runId = String(summary.runId);
      assert.match(runId, /^bench-/);

      const listed = await call(s.base, 'GET', '/api/benchmark');
      assert.equal(listed.status, 200);
      const runs = listed.body.runs as unknown as RunBody[];
      assert.equal(runs.length, 1);
      assert.equal(runs[0]?.id, runId);
      assert.equal(runs[0]?.status, 'done');
      assert.equal(runs[0]?.jobId, job.id);
      // 两臂通过率与（未知的）成本并列时由 p95 决定胜负，耗时读数会抖 —— 只断言「是某个跑成的臂」
      assert.ok(runs[0]?.bestArm === 'arm-1' || runs[0]?.bestArm === 'arm-2');
      assert.equal(runs[0]?.results.length, 2);
      assert.deepEqual(
        runs[0]?.arms.map((a) => a.label),
        ['m1', 'm2'],
      );
      const report = runs[0]?.results[0]?.report;
      assert.ok(report !== undefined);
      // 每臂报告也落在标准 reports 目录，看板报告页能看到
      assert.equal(
        (await call(s.base, 'GET', `/api/reports/${encodeURIComponent(report)}`)).status,
        200,
      );

      const detail = await call(s.base, 'GET', `/api/benchmark/${encodeURIComponent(runId)}`);
      assert.equal(detail.status, 200);
      assert.equal((detail.body.run as unknown as RunBody).id, runId);

      const missing = await call(s.base, 'GET', '/api/benchmark/bench-nope');
      assert.equal(missing.status, 404);
      assert.equal(missing.body.code, 'control.not_found');
      const unsafe = await call(s.base, 'GET', '/api/benchmark/..%2Fescape');
      assert.equal(unsafe.status, 404);

      const audit = (await call(s.base, 'GET', '/api/audit?limit=20')).body as unknown as {
        entries: Array<{ action: string; target?: string }>;
      };
      assert.ok(audit.entries.some((e) => e.action === 'benchmark.start' && e.target === job.id));
    } finally {
      await s.close();
    }
  });

  it('取消：运行中的记录关联 jobId；job 取消后记录为 cancelled', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const client = scriptedClient([
      async () => {
        await gate;
        return endTurn('hello');
      },
      async () => endTurn('hello'),
    ]);
    const s = await serve(makeProject(), { client });
    try {
      const started = await call(s.base, 'POST', '/api/benchmark', {
        body: { models: ['m1', 'm2'], only: ['a'] },
      });
      assert.equal(started.status, 200);
      const job = (started.body as unknown as JobBody).job;
      const running = await waitFor(
        async () =>
          (await call(s.base, 'GET', '/api/benchmark')).body as unknown as { runs: RunBody[] },
        (b) => b.runs.some((r) => r.status === 'running' && r.jobId === job.id),
      );
      assert.equal(running.runs[0]?.arms.length, 2);

      const cancel = await call(s.base, 'POST', `/api/jobs/${job.id}/cancel`, { body: {} });
      assert.equal(cancel.status, 200);
      release();
      const done = await waitFor(
        async () =>
          (await call(s.base, 'GET', '/api/benchmark')).body as unknown as { runs: RunBody[] },
        (b) => b.runs[0]?.status !== 'running',
      );
      assert.equal(done.runs[0]?.status, 'cancelled');
      const statuses = (done.runs[0]?.results ?? []).map((r) => r.status);
      assert.ok(
        statuses.every((x) => x === 'cancelled'),
        JSON.stringify(statuses),
      );

      const jobDone = (await call(s.base, 'GET', `/api/jobs/${job.id}`)).body as unknown as JobBody;
      assert.equal(jobDone.job.status, 'cancelled');
    } finally {
      release();
      await s.close();
    }
  });

  it('读侧降级：记录停在 running 但 job 已不在（重启中断）⇒ 报 failed；坏文件进 invalid', async () => {
    const root = makeProject();
    const dir = join(root, '.workspace', 'benchmarks');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'bench-stale.json'),
      JSON.stringify({
        id: 'bench-stale',
        createdAt: '2026-12-16T00:00:00.000Z',
        requestedBy: 'migor',
        status: 'running',
        jobId: 'job-vanished',
        params: { models: ['m1'] },
        caseFingerprint: 'fp',
        assetFingerprint: 'afp',
        cases: ['a'],
        arms: [{ id: 'arm-1', label: 'm1', model: 'm1' }],
        results: [],
      }),
      'utf8',
    );
    writeFileSync(join(dir, 'broken.json'), '{oops', 'utf8');
    const s = await serve(root);
    try {
      const list = (await call(s.base, 'GET', '/api/benchmark')).body as unknown as {
        runs: RunBody[];
        invalid: { name: string }[];
      };
      assert.equal(list.runs.length, 1);
      assert.equal(list.runs[0]?.status, 'failed');
      assert.match(list.runs[0]?.error ?? '', /job\.missing/);
      assert.deepEqual(
        list.invalid.map((i) => i.name),
        ['broken.json'],
      );
      const detail = (await call(s.base, 'GET', '/api/benchmark/bench-stale')).body as unknown as {
        run: RunBody;
      };
      assert.equal(detail.run.status, 'failed');
    } finally {
      await s.close();
    }
  });

  it('权限：未登录 401；viewer 可读不可发；operator 缺 CSRF 403；带 CSRF 可发表单校验 400', async () => {
    const env = { viewer: 'HARNESS_BENCH_VIEWER', operator: 'HARNESS_BENCH_OPERATOR' };
    process.env[env.viewer] = 'tok-bench-viewer';
    process.env[env.operator] = 'tok-bench-operator';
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
      const denied = await call(s.base, 'GET', '/api/benchmark');
      assert.equal(denied.status, 401);
      assert.equal(denied.body.code, 'control.unauthorized');

      const viewer = await login(s.base, 'tok-bench-viewer');
      const readable = await call(s.base, 'GET', '/api/benchmark', { cookie: viewer.cookie });
      assert.equal(readable.status, 200);
      const forbidden = await call(s.base, 'POST', '/api/benchmark', {
        cookie: viewer.cookie,
        csrf: viewer.csrf,
        body: { models: ['m1'] },
      });
      assert.equal(forbidden.status, 403);
      assert.equal(forbidden.body.code, 'control.forbidden');

      const op = await login(s.base, 'tok-bench-operator');
      const noCsrf = await call(s.base, 'POST', '/api/benchmark', {
        cookie: op.cookie,
        body: { models: ['m1'] },
      });
      assert.equal(noCsrf.status, 403);
      assert.equal(noCsrf.body.code, 'control.forbidden');
      const invalid = await call(s.base, 'POST', '/api/benchmark', {
        cookie: op.cookie,
        csrf: op.csrf,
        body: { bogus: 1 },
      });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.code, 'control.invalid');
    } finally {
      await s.close();
      delete process.env[env.viewer];
      delete process.env[env.operator];
    }
  });
});
