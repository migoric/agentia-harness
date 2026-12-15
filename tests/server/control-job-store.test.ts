import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scriptedClient } from '@migor/agentia';
import { call, makeProject, serve, waitFor } from './control-helpers.ts';

/** 任务记录持久化：完成的任务重启后仍在；重启时未完成的标 job.interrupted */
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

interface JobViewLite {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly error?: { readonly code: string; readonly message: string };
  readonly result?: { readonly ok: boolean; readonly summary: Record<string, unknown> };
}

describe('操作面 / 任务记录持久化', () => {
  it('完成的任务写进 .workspace/jobs/；新服务恢复列表与详情；未完成的标 job.interrupted', async () => {
    const root = makeProject();
    const first = await serve(root, { client: scriptedClient([endTurn('hello 世界')]) });
    let jobId = '';
    try {
      const started = await call(first.base, 'POST', '/api/jobs', {
        body: { kind: 'eval', params: { only: ['a'], noHistory: true } },
      });
      assert.equal(started.status, 200);
      jobId = (started.body as unknown as { job: { id: string } }).job.id;
      const done = await waitFor(
        async () =>
          (await call(first.base, 'GET', `/api/jobs/${jobId}`)).body as unknown as {
            job: JobViewLite;
          },
        (b) => b.job.status === 'succeeded',
      );
      assert.equal(done.job.result?.summary.total, 1);
      assert.ok(existsSync(join(root, '.workspace', 'jobs', `${jobId}.json`)), '任务记录应落盘');
    } finally {
      await first.close();
    }

    // 模拟崩溃前留下的半截任务：盘上是 running，重启后应标 interrupted
    const runningId = 'job-running-crash';
    mkdirSync(join(root, '.workspace', 'jobs'), { recursive: true });
    writeFileSync(
      join(root, '.workspace', 'jobs', `${runningId}.json`),
      JSON.stringify({
        id: runningId,
        kind: 'eval',
        status: 'running',
        createdAt: new Date().toISOString(),
        requestedBy: 'ann',
        params: {},
        progress: { stage: 'running', message: '开始执行', updatedAt: new Date().toISOString() },
      }),
      'utf8',
    );

    const second = await serve(root, { client: scriptedClient([]) });
    try {
      const list = (await call(second.base, 'GET', '/api/jobs?limit=10')).body as unknown as {
        jobs: JobViewLite[];
      };
      const old = list.jobs.find((j) => j.id === jobId);
      assert.equal(old?.status, 'succeeded');
      const detail = (await call(second.base, 'GET', `/api/jobs/${jobId}`)).body as unknown as {
        job: JobViewLite;
      };
      assert.equal(detail.job.status, 'succeeded');
      assert.equal(detail.job.result?.summary.passed, 1);

      const crashed = list.jobs.find((j) => j.id === runningId);
      assert.equal(crashed?.status, 'failed');
      assert.equal(crashed?.error?.code, 'job.interrupted');
      assert.match(String(crashed?.error?.message), /重启/);
    } finally {
      await second.close();
    }
  });
});
