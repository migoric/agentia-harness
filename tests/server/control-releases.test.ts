/**
 * 发布账本与 release 面：`releases.ts` 读写 / `release` 任务参数白名单 /
 * `GET|POST /api/releases` / 闭环视图里的 `remote` 摘要。
 *
 * 真的把文件推到远端由 `tests/rsi/remote-session.test.ts` 用假服务覆盖；
 * 这里只看操作面的接线与「失败如实落成 job.error」。
 */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { discoverAssets } from '../../src/assets/discover.js';
import { findAsset } from '../../src/assets/types.js';
import { loadConfig } from '../../src/config/index.js';
import { HarnessError } from '../../src/errors.js';
import {
  appendRelease,
  digestsOf,
  listReleases,
  readReleases,
  releasesPath,
} from '../../src/rsi/accept/releases.js';
import { bodyDigest } from '../../src/rsi/verify/prompt-wire.js';
import { normalizeJobParams } from '../../src/server/control/job-params.js';
import { call, login, makeProject, serve, waitFor } from './control-helpers.ts';

interface ReleasesBody {
  readonly releases: ReadonlyArray<{
    readonly id: string;
    readonly action: string;
    readonly variant?: string;
    readonly proposalId?: string;
    readonly proposalIds?: readonly string[];
    readonly digests: Record<string, string>;
  }>;
  readonly remote: null | {
    readonly url: string;
    readonly variant: string | null;
    readonly allowStaging: boolean;
    readonly prompts: readonly string[];
  };
}

interface JobBody {
  readonly job: {
    readonly id: string;
    readonly kind: string;
    readonly status: string;
    readonly params: Record<string, unknown>;
    readonly error?: { code: string; message: string };
  };
}

const REMOTE = {
  url: 'http://127.0.0.1:1',
  agent: 'main',
  prompts: { 'agent:main': 'agents/main.md' },
  variant: 'shadow',
};

describe('发布账本 / releases.ts', () => {
  it('空账本 / 追加 / 新在前 / 坏文件拒读 / digest 按映射算', () => {
    const root = makeProject({ remote: REMOTE });
    const config = loadConfig(root);
    assert.deepEqual(readReleases(config), []);
    assert.equal(listReleases(config).length, 0);

    const first = appendRelease(config, {
      action: 'publish',
      remoteUrl: REMOTE.url,
      digests: { 'agent:main': 'aaa' },
      assets: 'fp-1',
      note: '首发',
      at: '2026-01-01T00:00:00.000Z',
    });
    const second = appendRelease(config, {
      action: 'canary',
      variant: 'shadow',
      remoteUrl: REMOTE.url,
      digests: { 'agent:main': 'bbb' },
      proposalIds: ['p-1'],
      cycleIds: ['cyc-1'],
    });
    const third = appendRelease(config, {
      action: 'rollback',
      digests: { 'agent:main': 'aaa2' },
      proposalId: 'p-1',
      previousReleaseId: second.id,
      note: '验证回归',
    });
    assert.notEqual(first.id, second.id);
    assert.match(first.id, /^rel-/);
    const all = listReleases(config);
    assert.deepEqual(
      all.map((r) => r.id),
      [third.id, second.id, first.id],
    );
    assert.equal(listReleases(config, 1)[0]?.id, third.id);
    assert.equal(second.variant, 'shadow');
    assert.deepEqual(second.proposalIds, ['p-1']);
    assert.equal(third.previousReleaseId, second.id);
    assert.equal(first.at, '2026-01-01T00:00:00.000Z');
    assert.equal(readReleases(config).length, 3);

    const assets = discoverAssets({
      skills: config.skillsDir,
      agents: config.agentsDir,
      tools: config.toolsDir,
    });
    const body = findAsset(assets, 'agent:main')?.body;
    assert.equal(typeof body, 'string');
    assert.deepEqual(digestsOf(config, assets), { 'agent:main': bodyDigest(body ?? '') });
    // 没配 remote 或资产里没有的目标不写假值
    const bare = loadConfig(makeProject());
    assert.deepEqual(digestsOf(bare, assets), {});

    // 坏文件：解析失败与形状不对都拒绝猜
    const path = releasesPath(config);
    writeFileSync(path, '{not json', 'utf8');
    assert.throws(
      () => readReleases(config),
      (e: unknown) => e instanceof HarnessError && e.code === 'rsi.bad_record',
    );
    writeFileSync(path, JSON.stringify([{ id: 'x' }]), 'utf8');
    assert.throws(
      () => readReleases(config),
      (e: unknown) => e instanceof HarnessError && e.code === 'rsi.bad_record',
    );
    writeFileSync(path, JSON.stringify({ not: 'array' }), 'utf8');
    assert.throws(
      () => readReleases(config),
      (e: unknown) => e instanceof HarnessError && e.code === 'rsi.bad_record',
    );
  });
});

describe('操作面 / release 参数', () => {
  it('eval / rsi 透传 remote；release 只认 publish|rollback 与白名单键', () => {
    assert.deepEqual(normalizeJobParams('eval', { remote: { variant: 'shadow' } }), {
      remote: { variant: 'shadow' },
    });
    assert.deepEqual(normalizeJobParams('rsi', { rounds: 1, remote: 'http://svc/' }), {
      rounds: 1,
      remote: { url: 'http://svc' },
    });
    assert.deepEqual(normalizeJobParams('rsi', { search: 2 }), { search: 2 });
    for (const search of [0, 7, 1.5]) {
      assert.throws(
        () => normalizeJobParams('rsi', { search }),
        (e: unknown) => e instanceof HarnessError && e.code === 'control.invalid',
        `search=${search}`,
      );
    }
    assert.equal(normalizeJobParams('eval', { remote: false }).remote, undefined);
    for (const raw of [
      { remote: { bogus: 1 } },
      { remote: 'ftp://svc' },
      { remote: { variant: 'bad slot' } },
    ]) {
      assert.throws(
        () => normalizeJobParams('eval', raw),
        (e: unknown) => e instanceof HarnessError && e.code === 'control.invalid',
        JSON.stringify(raw),
      );
    }

    assert.deepEqual(
      normalizeJobParams('release', { action: 'publish', remote: { variant: 'shadow' } }),
      { action: 'publish', remote: { variant: 'shadow' } },
    );
    assert.deepEqual(
      normalizeJobParams('release', { action: 'rollback', reason: '手改坏了', proposalId: 'p-1' }),
      { action: 'rollback', reason: '手改坏了', proposalId: 'p-1' },
    );
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{}, /action 只能是 publish 或 rollback/],
      [{ action: 'deploy' }, /action 只能是 publish 或 rollback/],
      [{ action: 'publish' }, /publish 需要 remote/],
      [{ action: 'rollback', bogus: 1 }, /不认识 "bogus"/],
      [{ action: 'rollback', remote: { bogus: 1 } }, /remote 里不认识 "bogus"/],
      [{ action: 'rollback', proposalId: '' }, /proposalId 必须是非空字符串/],
    ];
    for (const [raw, pattern] of bad) {
      assert.throws(
        () => normalizeJobParams('release', raw),
        (e: unknown) =>
          e instanceof HarnessError && e.code === 'control.invalid' && pattern.test(e.message),
        JSON.stringify(raw),
      );
    }
  });
});

describe('操作面 /api/releases', () => {
  it('没配 remote：账本空、remote 为 null；闭环视图同样为 null', async () => {
    const s = await serve(makeProject());
    try {
      const r = await call(s.base, 'GET', '/api/releases');
      assert.equal(r.status, 200);
      const body = r.body as unknown as ReleasesBody;
      assert.deepEqual(body.releases, []);
      assert.equal(body.remote, null);

      const loop = await call(s.base, 'GET', '/api/loop');
      assert.equal(loop.status, 200);
      assert.equal((loop.body as { remote: unknown }).remote, null);
    } finally {
      await s.close();
    }
  });

  it('配了 remote：GET 带摘要 / 非法 POST 400 / 发布缺凭据落成 job.error 并写审计', async () => {
    const saved = process.env.HARNESS_REMOTE_TOKEN;
    delete process.env.HARNESS_REMOTE_TOKEN;
    const root = makeProject({ remote: REMOTE });
    const s = await serve(root);
    try {
      const info = await call(s.base, 'GET', '/api/releases');
      assert.equal(info.status, 200);
      const view = info.body as unknown as ReleasesBody;
      assert.deepEqual(view.releases, []);
      assert.deepEqual(view.remote, {
        url: REMOTE.url,
        variant: 'shadow',
        allowStaging: false,
        prompts: ['agent:main'],
      });
      const loop = await call(s.base, 'GET', '/api/loop');
      assert.deepEqual((loop.body as { remote: unknown }).remote, view.remote);

      for (const body of [
        { action: 'deploy' },
        { action: 'publish' },
        { action: 'publish', bogus: 1 },
      ]) {
        const bad = await call(s.base, 'POST', '/api/releases', { body });
        assert.equal(bad.status, 400, JSON.stringify(body));
        assert.equal(bad.body.code, 'control.invalid');
      }
      const badJob = await call(s.base, 'POST', '/api/jobs', {
        body: { kind: 'release', params: { action: 'publish' } },
      });
      assert.equal(badJob.status, 400);
      assert.equal(badJob.body.code, 'control.invalid');

      const started = await call(s.base, 'POST', '/api/releases', {
        body: { action: 'publish', remote: {}, reason: '手动推一把' },
      });
      assert.equal(started.status, 200);
      const job = (started.body as unknown as JobBody).job;
      assert.equal(job.kind, 'release');
      assert.equal(job.params.action, 'publish');
      const done = await waitFor(
        async () => (await call(s.base, 'GET', `/api/jobs/${job.id}`)).body as unknown as JobBody,
        (b) => b.job.status !== 'queued' && b.job.status !== 'running',
      );
      assert.equal(done.job.status, 'failed');
      assert.match(done.job.error?.message ?? '', /HARNESS_REMOTE_TOKEN/);

      const rollback = await call(s.base, 'POST', '/api/jobs', {
        body: { kind: 'release', params: { action: 'rollback' } },
      });
      assert.equal(rollback.status, 200);
      const rbJob = (rollback.body as unknown as JobBody).job;
      const rbDone = await waitFor(
        async () => (await call(s.base, 'GET', `/api/jobs/${rbJob.id}`)).body as unknown as JobBody,
        (b) => b.job.status !== 'queued' && b.job.status !== 'running',
      );
      assert.equal(rbDone.job.status, 'failed');
      assert.match(rbDone.job.error?.message ?? '', /没有可回滚|回滚/);

      const audit = (await call(s.base, 'GET', '/api/audit?limit=30')).body as unknown as {
        entries: Array<{ action: string; target?: string }>;
      };
      assert.ok(audit.entries.some((e) => e.action === 'release.start' && e.target === job.id));
      // 失败的发布不该在账本上留痕（账本只记真的推过 / 真回滚过的）
      const after = await call(s.base, 'GET', '/api/releases');
      assert.deepEqual((after.body as unknown as ReleasesBody).releases, []);
    } finally {
      await s.close();
      if (saved !== undefined) process.env.HARNESS_REMOTE_TOKEN = saved;
    }
  });

  it('权限：未登录 401（GET/POST 都要鉴权），账本写到文件后 GET 能读回', async () => {
    process.env.HARNESS_REL_VIEWER = 'tok-rel-viewer';
    const root = makeProject({
      remote: REMOTE,
      server: { users: [{ name: 'vic', role: 'viewer', tokenEnv: 'HARNESS_REL_VIEWER' }] },
    });
    mkdirSync(join(root, '.workspace', 'rsi'), { recursive: true });
    writeFileSync(
      join(root, '.workspace', 'rsi', 'releases.json'),
      JSON.stringify([
        { schema: 1, id: 'rel-1', at: '2026-01-01T00:00:00.000Z', action: 'publish', digests: {} },
      ]),
      'utf8',
    );
    const s = await serve(root);
    try {
      const denied = await call(s.base, 'GET', '/api/releases');
      assert.equal(denied.status, 401);
      const deniedPost = await call(s.base, 'POST', '/api/releases', {
        body: { action: 'rollback' },
      });
      assert.equal(deniedPost.status, 401);
      const v = await login(s.base, 'tok-rel-viewer');
      const ok = await call(s.base, 'GET', '/api/releases', { cookie: v.cookie });
      assert.equal(ok.status, 200);
      const body = ok.body as unknown as ReleasesBody;
      assert.equal(body.releases[0]?.id, 'rel-1');
      assert.equal(body.releases[0]?.action, 'publish');
      const forbidden = await call(s.base, 'POST', '/api/releases', {
        cookie: v.cookie,
        csrf: v.csrf,
        body: { action: 'rollback' },
      });
      assert.equal(forbidden.status, 403);
      assert.equal(forbidden.body.code, 'control.forbidden');
    } finally {
      await s.close();
      delete process.env.HARNESS_REL_VIEWER;
    }
  });
});
