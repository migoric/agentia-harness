import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { scriptedClient } from '@migor/agentia';
import { call, login, makeProject, serve, waitFor } from './control-helpers.ts';

/** 数据集 HTTP 面：源资产 CRUD / 采集 job / 标注乐观锁 / 回流 / 取消 / 读侧降级 / 权限与审计 */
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

const DS = { name: 'faq', task: '问：{{q}}', rows: 'key,q\nr1,你好\nr2,再见\n' };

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
  readonly dataset: string;
  readonly status: string;
  readonly jobId?: string;
  readonly rowKeys: string[];
  readonly rows: Array<{ key: string; status: string; output: string; error?: string }>;
}

function w(root: string, rel: string, text: string): void {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text, 'utf8');
}

describe('操作面 /api/datasets', () => {
  it('新建 → 校验 → 保存乐观锁 → 发起采集 job → 标注 → 回流成用例 → 审计', async () => {
    const root = makeProject();
    const s = await serve(root, { client: scriptedClient([async () => endTurn('你好呀')]) });
    try {
      const empty = await call(s.base, 'GET', '/api/datasets');
      assert.equal(empty.status, 200);
      assert.deepEqual(empty.body.datasets, []);
      assert.deepEqual(empty.body.runs, []);

      for (const body of [
        { rows: DS.rows, task: DS.task },
        { name: 'bad name', rows: DS.rows, task: DS.task },
        { name: 'faq', rows: DS.rows, task: '' },
        { name: 'faq', rows: '', task: DS.task },
        { name: 'faq', rows: 'key,q\nr1,a\nr1,b\n', task: DS.task },
        { name: 'faq', rows: 'k,a\nr1,1\n', task: DS.task },
        { name: 'faq', rows: 'key,q\nr1,a\n', task: '问：{{missing}}' },
      ]) {
        const bad = await call(s.base, 'POST', '/api/datasets', { body });
        assert.equal(bad.status, 400, JSON.stringify(body));
        assert.equal(bad.body.code, 'control.invalid');
      }

      const created = await call(s.base, 'POST', '/api/datasets', { body: DS });
      assert.equal(created.status, 200);
      assert.equal(created.body.created, true);
      const summary = created.body.dataset as {
        name: string;
        rowCount: number;
        columns: string[];
      };
      assert.equal(summary.name, 'faq');
      assert.equal(summary.rowCount, 2);
      assert.deepEqual(summary.columns, ['key', 'q']);
      const fp1 = String(created.body.fingerprint);
      assert.match(fp1, /^[0-9a-f]{12,}$/);

      const dup = await call(s.base, 'POST', '/api/datasets', { body: DS });
      assert.equal(dup.status, 409);
      assert.equal(dup.body.code, 'control.conflict');

      const listed = await call(s.base, 'GET', '/api/datasets');
      assert.equal((listed.body.datasets as unknown[]).length, 1);

      const detail = await call(s.base, 'GET', '/api/datasets/faq');
      assert.equal(detail.status, 200);
      const d = detail.body.dataset as { rows: Array<{ key: string; cells: { q: string } }> };
      assert.deepEqual(
        d.rows.map((r) => [r.key, r.cells.q]),
        [
          ['r1', '你好'],
          ['r2', '再见'],
        ],
      );
      assert.deepEqual(detail.body.cases, []);

      const missing = await call(s.base, 'GET', '/api/datasets/nope');
      assert.equal(missing.status, 404);
      assert.equal(missing.body.code, 'control.not_found');
      const badName = await call(s.base, 'GET', '/api/datasets/bad.name');
      assert.equal(badName.status, 400);
      assert.equal(badName.body.code, 'control.invalid');

      const wrongFp = await call(s.base, 'PUT', '/api/datasets/faq', {
        body: { ...DS, description: '新描述', fingerprint: 'stale-fp' },
      });
      assert.equal(wrongFp.status, 409);
      assert.equal(wrongFp.body.code, 'control.conflict');
      const noFp = await call(s.base, 'PUT', '/api/datasets/faq', {
        body: { ...DS, description: '新描述' },
      });
      assert.equal(noFp.status, 409);

      const saved = await call(s.base, 'PUT', '/api/datasets/faq', {
        body: { ...DS, description: '常见问题', fingerprint: fp1 },
      });
      assert.equal(saved.status, 200);
      const fp2 = String(saved.body.fingerprint);
      assert.notEqual(fp2, fp1);
      const putMissing = await call(s.base, 'PUT', '/api/datasets/nope', {
        body: { ...DS, fingerprint: fp2 },
      });
      assert.equal(putMissing.status, 404);

      // 引用该数据集的用例模板
      w(
        root,
        'evals/refund.md',
        '---\nname: refund\ndataset: faq\nexpect_ok: true\n---\n\n问：{{q}}\n',
      );
      const withCase = await call(s.base, 'GET', '/api/datasets/faq');
      assert.deepEqual(withCase.body.cases, ['refund']);

      // 采集参数错先被 job 白名单拦下（400，不进队列）
      for (const body of [{ bogus: 1 }, { only: [] }, { concurrency: 0 }, { retries: -1 }]) {
        const bad = await call(s.base, 'POST', '/api/datasets/faq/runs', { body });
        assert.equal(bad.status, 400, JSON.stringify(body));
        assert.equal(bad.body.code, 'control.invalid');
      }

      const started = await call(s.base, 'POST', '/api/datasets/faq/runs', {
        body: { only: ['r1'], concurrency: 1, timeoutMs: 5000 },
      });
      assert.equal(started.status, 200);
      const job = (started.body as unknown as JobBody).job;
      assert.equal(job.kind, 'dataset');
      assert.deepEqual(job.result, undefined);
      const done = await waitFor(
        async () => (await call(s.base, 'GET', `/api/jobs/${job.id}`)).body as unknown as JobBody,
        (v) => !['queued', 'running'].includes(v.job.status),
      );
      assert.equal(done.job.status, 'succeeded', JSON.stringify(done.job.error));
      const sum = done.job.result?.summary ?? {};
      assert.equal(sum.status, 'done');
      assert.equal(sum.dataset, 'faq');
      assert.equal(sum.planned, 1);
      assert.equal(sum.ok, 1);
      assert.equal(sum.failed, 0);
      const runId = String(sum.runId);
      assert.match(runId, /^ds-/);

      const runRes = await call(
        s.base,
        'GET',
        `/api/datasets/faq/runs/${encodeURIComponent(runId)}`,
      );
      assert.equal(runRes.status, 200);
      const run = runRes.body.run as unknown as RunBody;
      assert.equal(run.id, runId);
      assert.equal(run.status, 'done');
      assert.equal(run.jobId, job.id);
      assert.deepEqual(run.rowKeys, ['r1']);
      assert.equal(run.rows[0]?.output, '你好呀');
      assert.equal(run.rows[0]?.status, 'ok');
      const labels0 = runRes.body.labels as {
        labels: Record<string, unknown>;
        fingerprint: string;
      };
      assert.deepEqual(labels0.labels, {});
      assert.equal(labels0.fingerprint, '');

      const noLabels = await call(s.base, 'POST', `/api/datasets/faq/runs/${runId}/harvest`, {
        body: {},
      });
      assert.equal(noLabels.status, 400);
      assert.match(String(noLabels.body.error), /没有已标 fail 的行可回流/);

      for (const body of [
        { changes: [] },
        { changes: [{ key: 'r1', verdict: 'maybe' }] },
        { changes: [{ key: '', verdict: 'pass' }] },
      ]) {
        const bad = await call(s.base, 'PUT', `/api/datasets/faq/runs/${runId}/labels`, { body });
        assert.equal(bad.status, 400, JSON.stringify(body));
        assert.equal(bad.body.code, 'control.invalid');
      }
      const outOfRun = await call(s.base, 'PUT', `/api/datasets/faq/runs/${runId}/labels`, {
        body: { changes: [{ key: 'r2', verdict: 'fail' }] },
      });
      assert.equal(outOfRun.status, 409);
      assert.equal(outOfRun.body.code, 'control.conflict');

      const labeled = await call(s.base, 'PUT', `/api/datasets/faq/runs/${runId}/labels`, {
        body: { changes: [{ key: 'r1', verdict: 'fail', note: '答非所问' }] },
      });
      assert.equal(labeled.status, 200);
      assert.equal(labeled.body.changed, 1);
      const fp = String(labeled.body.fingerprint);
      assert.ok(fp.length > 0);
      const merged = labeled.body.labels as Record<string, { verdict: string; note?: string }>;
      assert.equal(merged.r1?.verdict, 'fail');
      assert.equal(merged.r1?.note, '答非所问');

      const stale = await call(s.base, 'PUT', `/api/datasets/faq/runs/${runId}/labels`, {
        body: { changes: [{ key: 'r1', verdict: 'pass' }], fingerprint: 'old-fp' },
      });
      assert.equal(stale.status, 409);
      assert.match(String(stale.body.error), /指纹不符/);

      // 不给 note 保留旧备注
      const relabeled = await call(s.base, 'PUT', `/api/datasets/faq/runs/${runId}/labels`, {
        body: { changes: [{ key: 'r1', verdict: 'fail' }], fingerprint: fp },
      });
      assert.equal(relabeled.status, 200);
      assert.equal(
        (relabeled.body.labels as Record<string, { note?: string }>).r1?.note,
        '答非所问',
      );
      // note: null 清空
      const cleared = await call(s.base, 'PUT', `/api/datasets/faq/runs/${runId}/labels`, {
        body: {
          changes: [{ key: 'r1', verdict: 'fail', note: null }],
          fingerprint: String(relabeled.body.fingerprint),
        },
      });
      assert.equal(cleared.status, 200);
      assert.equal((cleared.body.labels as Record<string, { note?: string }>).r1?.note, undefined);

      const badKeys = await call(s.base, 'POST', `/api/datasets/faq/runs/${runId}/harvest`, {
        body: { keys: ['r2'] },
      });
      assert.equal(badKeys.status, 409);
      const emptyKeys = await call(s.base, 'POST', `/api/datasets/faq/runs/${runId}/harvest`, {
        body: { keys: [] },
      });
      assert.equal(emptyKeys.status, 400);

      const harvested = await call(s.base, 'POST', `/api/datasets/faq/runs/${runId}/harvest`, {
        body: {},
      });
      assert.equal(harvested.status, 200);
      const createdCases = harvested.body.created as Array<{
        name: string;
        file: string;
        key: string;
      }>;
      assert.deepEqual(
        createdCases.map((c) => [c.name, c.key]),
        [['faq-r1', 'r1']],
      );
      assert.equal(createdCases[0]?.file, 'evals/faq-r1.md');
      const text = readFileSync(join(root, 'evals/faq-r1.md'), 'utf8');
      assert.match(text, /^name: faq-r1$/m);
      assert.match(text, /^expect_ok: true$/m);
      assert.match(text, /来源 dataset: faq/);
      assert.match(text, /问：你好/);

      // 再回流同一行：撞名走 run 后缀；第三次两边都占满 ⇒ 409
      const again = await call(s.base, 'POST', `/api/datasets/faq/runs/${runId}/harvest`, {
        body: { keys: ['r1'] },
      });
      assert.equal(again.status, 200);
      const second = (again.body.created as Array<{ name: string }>)[0]?.name ?? '';
      assert.match(second, /^faq-r1-[a-z0-9]{6}$/);
      const third = await call(s.base, 'POST', `/api/datasets/faq/runs/${runId}/harvest`, {
        body: { keys: ['r1'] },
      });
      assert.equal(third.status, 409);
      assert.equal(third.body.code, 'control.conflict');

      const detail2 = await call(s.base, 'GET', '/api/datasets/faq');
      // cases 只列「引用该数据集的模板」（回流出来的用例是独立用例，不引用 dataset:）
      assert.deepEqual(detail2.body.cases, ['refund']);
      assert.ok(readFileSync(join(root, 'evals', `${second}.md`), 'utf8').includes('问：你好'));
      const runs = detail2.body.runs as unknown as RunBody[];
      assert.equal(runs.length, 1);
      assert.equal(runs[0]?.id, runId);

      const audit = (await call(s.base, 'GET', '/api/audit?limit=50')).body as unknown as {
        entries: Array<{ action: string; target?: string }>;
      };
      for (const action of [
        'dataset.create',
        'dataset.save',
        'dataset.start',
        'dataset.label',
        'dataset.harvest',
      ]) {
        assert.ok(
          audit.entries.some((e) => e.action === action),
          `审计里缺 ${action}`,
        );
      }
    } finally {
      await s.close();
    }
  });

  it('取消：运行中的采集记录关联 jobId；job 取消后未跑的行记 cancelled', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const client = scriptedClient([
      async () => {
        await gate;
        return endTurn('你好呀');
      },
      async () => endTurn('再见'),
    ]);
    const root = makeProject();
    const s = await serve(root, { client });
    try {
      const created = await call(s.base, 'POST', '/api/datasets', { body: DS });
      assert.equal(created.status, 200);
      const started = await call(s.base, 'POST', '/api/datasets/faq/runs', {
        body: { concurrency: 1 },
      });
      const job = (started.body as unknown as JobBody).job;
      const running = await waitFor(
        async () =>
          (await call(s.base, 'GET', '/api/datasets/faq')).body as unknown as { runs: RunBody[] },
        (b) => b.runs.some((r) => r.status === 'running' && r.jobId === job.id),
      );
      const runId = running.runs[0]?.id ?? '';
      assert.equal(running.runs[0]?.rows.length, 0);

      const cancel = await call(s.base, 'POST', `/api/jobs/${job.id}/cancel`, { body: {} });
      assert.equal(cancel.status, 200);
      release();
      const finished = await waitFor(
        async () =>
          (await call(s.base, 'GET', `/api/datasets/faq/runs/${encodeURIComponent(runId)}`))
            .body as unknown as { run: RunBody },
        (b) => b.run.status !== 'running',
      );
      assert.equal(finished.run.status, 'cancelled');
      assert.deepEqual(
        finished.run.rows.map((r) => r.status),
        ['cancelled', 'cancelled'],
      );
      const jobDone = (await call(s.base, 'GET', `/api/jobs/${job.id}`)).body as unknown as JobBody;
      assert.equal(jobDone.job.status, 'cancelled');
    } finally {
      release();
      await s.close();
    }
  });

  it('读侧降级：记录停在 running 但 job 不在 ⇒ 报 failed；坏文件进 invalidRuns', async () => {
    const root = makeProject();
    const s = await serve(root);
    try {
      const created = await call(s.base, 'POST', '/api/datasets', { body: DS });
      assert.equal(created.status, 200);
      const runsDir = join(root, '.workspace', 'datasets', 'faq', 'runs');
      mkdirSync(runsDir, { recursive: true });
      writeFileSync(
        join(runsDir, 'ds-stale.json'),
        JSON.stringify({
          id: 'ds-stale',
          dataset: 'faq',
          createdAt: '2026-12-16T00:00:00.000Z',
          requestedBy: 'migor',
          status: 'running',
          jobId: 'job-vanished',
          params: {},
          datasetFingerprint: 'fp',
          assetFingerprint: 'afp',
          rowKeys: ['r1'],
          rows: [],
        }),
        'utf8',
      );
      writeFileSync(join(runsDir, 'broken.json'), '{oops', 'utf8');

      const list = (await call(s.base, 'GET', '/api/datasets')).body as unknown as {
        runs: RunBody[];
        invalidRuns: Array<{ name: string }>;
      };
      assert.equal(list.runs.length, 1);
      assert.equal(list.runs[0]?.status, 'failed');
      assert.match(String((list.runs[0] as unknown as { error?: string }).error), /job\.missing/);
      assert.deepEqual(
        list.invalidRuns.map((i) => i.name),
        ['faq/broken.json'],
      );
      const detail = (await call(s.base, 'GET', '/api/datasets/faq')).body as unknown as {
        runs: RunBody[];
      };
      assert.equal(detail.runs[0]?.status, 'failed');

      const stale = await call(s.base, 'GET', '/api/datasets/faq/runs/ds-stale');
      assert.equal(stale.status, 200);
      assert.equal((stale.body.run as unknown as RunBody).status, 'failed');
      const missing = await call(s.base, 'GET', '/api/datasets/faq/runs/ds-nope');
      assert.equal(missing.status, 404);
      assert.equal(missing.body.code, 'control.not_found');
      const badId = await call(s.base, 'GET', '/api/datasets/faq/runs/..%2Fescape');
      assert.equal(badId.status, 404);

      // 手工坏的标注文件读成空标注（不炸详情页）
      const labelsDir = join(root, '.workspace', 'datasets', 'faq', 'labels');
      mkdirSync(labelsDir, { recursive: true });
      writeFileSync(join(labelsDir, 'ds-stale.json'), '{oops', 'utf8');
      const view = (await call(s.base, 'GET', '/api/datasets/faq/runs/ds-stale')).body as {
        labels: { labels: Record<string, unknown>; fingerprint: string };
      };
      assert.deepEqual(view.labels.labels, {});
      assert.equal(view.labels.fingerprint, '');
    } finally {
      await s.close();
    }
  });

  it('权限：未登录 401；viewer 只读；annotator 可保存与标注不能发起采集；operator 缺 CSRF 403', async () => {
    const env = {
      viewer: 'HARNESS_DS_VIEWER',
      annotator: 'HARNESS_DS_ANNOTATOR',
      operator: 'HARNESS_DS_OPERATOR',
    };
    process.env[env.viewer] = 'tok-ds-viewer';
    process.env[env.annotator] = 'tok-ds-annotator';
    process.env[env.operator] = 'tok-ds-operator';
    const root = makeProject({
      server: {
        users: [
          { name: 'vic', role: 'viewer', tokenEnv: env.viewer },
          { name: 'ana', role: 'annotator', tokenEnv: env.annotator },
          { name: 'oli', role: 'operator', tokenEnv: env.operator },
        ],
      },
    });
    const s = await serve(root);
    try {
      const denied = await call(s.base, 'GET', '/api/datasets');
      assert.equal(denied.status, 401);
      assert.equal(denied.body.code, 'control.unauthorized');

      const viewer = await login(s.base, 'tok-ds-viewer');
      const readable = await call(s.base, 'GET', '/api/datasets', { cookie: viewer.cookie });
      assert.equal(readable.status, 200);
      const viewerWrite = await call(s.base, 'POST', '/api/datasets', {
        cookie: viewer.cookie,
        csrf: viewer.csrf,
        body: DS,
      });
      assert.equal(viewerWrite.status, 403);
      assert.equal(viewerWrite.body.code, 'control.forbidden');

      const ann = await login(s.base, 'tok-ds-annotator');
      const annCreate = await call(s.base, 'POST', '/api/datasets', {
        cookie: ann.cookie,
        csrf: ann.csrf,
        body: DS,
      });
      assert.equal(annCreate.status, 200);
      const annRun = await call(s.base, 'POST', '/api/datasets/faq/runs', {
        cookie: ann.cookie,
        csrf: ann.csrf,
        body: {},
      });
      assert.equal(annRun.status, 403);
      assert.equal(annRun.body.code, 'control.forbidden');

      // 一条已完成的采集（手工落盘）：annotator 可标注、可回流
      const runsDir = join(root, '.workspace', 'datasets', 'faq', 'runs');
      mkdirSync(runsDir, { recursive: true });
      writeFileSync(
        join(runsDir, 'ds-1.json'),
        JSON.stringify({
          id: 'ds-1',
          dataset: 'faq',
          createdAt: '2026-12-16T00:00:00.000Z',
          finishedAt: '2026-12-16T00:00:01.000Z',
          requestedBy: 'ana',
          status: 'done',
          stopReason: 'completed',
          params: {},
          datasetFingerprint: 'fp',
          assetFingerprint: 'afp',
          rowKeys: ['r1'],
          rows: [
            {
              key: 'r1',
              task: '问：你好',
              status: 'ok',
              ok: true,
              stopReason: 'end_turn',
              output: 'yo',
              tokens: 1,
              costKnown: false,
              durationMs: 1,
              iterations: 1,
            },
          ],
        }),
        'utf8',
      );
      const annLabel = await call(s.base, 'PUT', '/api/datasets/faq/runs/ds-1/labels', {
        cookie: ann.cookie,
        csrf: ann.csrf,
        body: { changes: [{ key: 'r1', verdict: 'fail' }] },
      });
      assert.equal(annLabel.status, 200);
      const annHarvest = await call(s.base, 'POST', '/api/datasets/faq/runs/ds-1/harvest', {
        cookie: ann.cookie,
        csrf: ann.csrf,
        body: {},
      });
      assert.equal(annHarvest.status, 200);
      assert.equal((annHarvest.body.created as Array<{ name: string }>)[0]?.name, 'faq-r1');

      const op = await login(s.base, 'tok-ds-operator');
      const noCsrf = await call(s.base, 'POST', '/api/datasets', {
        cookie: op.cookie,
        body: { ...DS, name: 'other' },
      });
      assert.equal(noCsrf.status, 403);
      assert.equal(noCsrf.body.code, 'control.forbidden');
      const invalid = await call(s.base, 'POST', '/api/datasets', {
        cookie: op.cookie,
        csrf: op.csrf,
        body: { name: 'other' },
      });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.code, 'control.invalid');
      const opRun = await call(s.base, 'POST', '/api/datasets/faq/runs', {
        cookie: op.cookie,
        csrf: op.csrf,
        body: { bogus: true },
      });
      assert.equal(opRun.status, 400);
      assert.equal(opRun.body.code, 'control.invalid');
    } finally {
      await s.close();
      delete process.env[env.viewer];
      delete process.env[env.annotator];
      delete process.env[env.operator];
    }
  });
});
