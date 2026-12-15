import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { call, login, makeProject, serve } from './control-helpers.ts';

/**
 * 操作面的身份与会话：未登录 401、登录换 cookie + CSRF、角色能力点、旧单 key 兼容、审计。
 */
const ENVS = {
  viewer: 'HARNESS_CTL_VIEWER',
  annotator: 'HARNESS_CTL_ANNOTATOR',
  operator: 'HARNESS_CTL_OPERATOR',
  approver: 'HARNESS_CTL_APPROVER',
} as const;
const TOKENS = {
  viewer: 'tok-viewer',
  annotator: 'tok-annotator',
  operator: 'tok-operator',
  approver: 'tok-approver',
} as const;

function usersProject(): string {
  const users = [
    { name: 'ann', role: 'viewer', tokenEnv: ENVS.viewer },
    { name: 'bob', role: 'annotator', tokenEnv: ENVS.annotator },
    { name: 'oli', role: 'operator', tokenEnv: ENVS.operator },
    { name: 'ada', role: 'approver', tokenEnv: ENVS.approver },
  ];
  return makeProject({ server: { users } });
}

function setTokens(): void {
  process.env[ENVS.viewer] = TOKENS.viewer;
  process.env[ENVS.annotator] = TOKENS.annotator;
  process.env[ENVS.operator] = TOKENS.operator;
  process.env[ENVS.approver] = TOKENS.approver;
}

describe('操作面鉴权', () => {
  it('未登录：数据面 401，session 探针 200 + authenticated:false', async () => {
    setTokens();
    const s = await serve(usersProject());
    try {
      const denied = await call(s.base, 'GET', '/api/reports');
      assert.equal(denied.status, 401);
      assert.equal(denied.body.code, 'web.unauthorized');

      const write = await call(s.base, 'PUT', '/api/judge-gold', {
        body: { fingerprint: null, entries: [] },
      });
      assert.equal(write.status, 401);
      assert.equal(write.body.code, 'control.unauthorized');

      const probe = await call(s.base, 'GET', '/api/auth/session');
      assert.equal(probe.status, 200);
      assert.equal(probe.body.authenticated, false);
      assert.equal(probe.body.authEnabled, true);
      assert.equal(probe.body.user, null);
      assert.equal(probe.body.csrf, null);
    } finally {
      await s.close();
      for (const k of Object.values(ENVS)) delete process.env[k];
    }
  });

  it('登录换 cookie + CSRF；写操作缺 CSRF 403；登出清会话', async () => {
    setTokens();
    const s = await serve(usersProject());
    try {
      const bad = await call(s.base, 'POST', '/api/auth/login', { body: { token: 'nope' } });
      assert.equal(bad.status, 401);
      assert.equal(bad.body.code, 'control.unauthorized');

      const sess = await login(s.base, TOKENS.annotator);
      assert.equal(sess.user, 'bob');
      assert.equal(sess.role, 'annotator');
      assert.match(sess.cookie, /^harness_session=/);

      // 会话可以读数据面（读侧也认 cookie）
      const read = await call(s.base, 'GET', '/api/reports', { cookie: sess.cookie });
      assert.equal(read.status, 200);

      const probe = await call(s.base, 'GET', '/api/auth/session', { cookie: sess.cookie });
      assert.equal(probe.status, 200);
      assert.equal(probe.body.authenticated, true);
      assert.equal(probe.body.via, 'session');
      assert.equal(probe.body.csrf, sess.csrf);
      assert.deepEqual(probe.body.user, { name: 'bob', role: 'annotator' });

      const noCsrf = await call(s.base, 'PUT', '/api/judge-gold', {
        cookie: sess.cookie,
        body: { fingerprint: null, entries: [] },
      });
      assert.equal(noCsrf.status, 403);
      assert.equal(noCsrf.body.code, 'control.forbidden');
      assert.match(String(noCsrf.body.error), /x-csrf-token/);

      const wrongCsrf = await call(s.base, 'PUT', '/api/judge-gold', {
        cookie: sess.cookie,
        csrf: 'wrong',
        body: { fingerprint: null, entries: [] },
      });
      assert.equal(wrongCsrf.status, 403);

      const withCsrf = await call(s.base, 'PUT', '/api/judge-gold', {
        cookie: sess.cookie,
        csrf: sess.csrf,
        body: { fingerprint: null, entries: [] },
      });
      assert.equal(withCsrf.status, 200);

      const outNoCsrf = await call(s.base, 'POST', '/api/auth/logout', { cookie: sess.cookie });
      assert.equal(outNoCsrf.status, 403);
      const out = await call(s.base, 'POST', '/api/auth/logout', {
        cookie: sess.cookie,
        csrf: sess.csrf,
      });
      assert.equal(out.status, 200);
      assert.equal(out.body.authenticated, false);
      assert.match(out.headers.get('set-cookie') ?? '', /Max-Age=0/);

      const after = await call(s.base, 'GET', '/api/auth/session', { cookie: sess.cookie });
      assert.equal(after.body.authenticated, false);
      const denied = await call(s.base, 'GET', '/api/reports', { cookie: sess.cookie });
      assert.equal(denied.status, 401);
    } finally {
      await s.close();
      for (const k of Object.values(ENVS)) delete process.env[k];
    }
  });

  it('角色能力点：viewer 只读 / annotator 标注与用例 / operator 任务与资产 / approver 审批', async () => {
    setTokens();
    const s = await serve(usersProject());
    try {
      const viewer = await login(s.base, TOKENS.viewer);
      const annotator = await login(s.base, TOKENS.annotator);
      const operator = await login(s.base, TOKENS.operator);
      const approver = await login(s.base, TOKENS.approver);

      // viewer：能读，不能写任何一处
      assert.equal((await call(s.base, 'GET', '/api/jobs', { cookie: viewer.cookie })).status, 200);
      for (const [method, path, body] of [
        ['PUT', '/api/judge-gold', { fingerprint: null, entries: [] }],
        ['POST', '/api/cases/preview', { name: 'a', text: 'x' }],
        ['POST', '/api/jobs', { kind: 'eval', params: {} }],
        ['POST', '/api/approvals/x/accept', {}],
        ['GET', '/api/audit', undefined],
      ] as const) {
        const r = await call(s.base, method, path, {
          cookie: viewer.cookie,
          csrf: viewer.csrf,
          ...(body !== undefined ? { body } : {}),
        });
        assert.equal(r.status, 403, `viewer ${method} ${path} 应 403`);
        assert.equal(r.body.code, 'control.forbidden');
      }

      // annotator：能标注与改用例，不能资产编辑 / 跑任务 / 审批 / 看审计
      assert.equal(
        (
          await call(s.base, 'PUT', '/api/judge-gold', {
            cookie: annotator.cookie,
            csrf: annotator.csrf,
            body: { fingerprint: null, entries: [] },
          })
        ).status,
        200,
      );
      const assetBody = await call(s.base, 'GET', '/api/assets/agent%3Amain', {
        cookie: annotator.cookie,
      });
      assert.equal(assetBody.status, 200);
      const putAsset = await call(s.base, 'PUT', '/api/assets/agent%3Amain', {
        cookie: annotator.cookie,
        csrf: annotator.csrf,
        body: { fingerprint: assetBody.body.fingerprint, text: assetBody.body.text },
      });
      assert.equal(putAsset.status, 403);
      assert.equal(
        (
          await call(s.base, 'POST', '/api/jobs', {
            cookie: annotator.cookie,
            csrf: annotator.csrf,
            body: { kind: 'eval' },
          })
        ).status,
        403,
      );
      assert.equal(
        (await call(s.base, 'GET', '/api/audit', { cookie: annotator.cookie })).status,
        403,
      );

      // operator：资产可写、任务可提交（预检错给 400 而不是 403）、审批仍 403
      const detail = await call(s.base, 'GET', '/api/assets/agent%3Amain', {
        cookie: operator.cookie,
      });
      const saved = await call(s.base, 'PUT', '/api/assets/agent%3Amain', {
        cookie: operator.cookie,
        csrf: operator.csrf,
        body: { fingerprint: detail.body.fingerprint, text: detail.body.text },
      });
      assert.equal(saved.status, 200);
      const badJob = await call(s.base, 'POST', '/api/jobs', {
        cookie: operator.cookie,
        csrf: operator.csrf,
        body: { kind: 'nope', params: {} },
      });
      assert.equal(badJob.status, 400);
      assert.equal(badJob.body.code, 'control.invalid');
      const approveByOperator = await call(s.base, 'POST', '/api/approvals/x/accept', {
        cookie: operator.cookie,
        csrf: operator.csrf,
        body: {},
      });
      assert.equal(approveByOperator.status, 403);

      // approver：审批能力通过（没有记录给 404 而不是 403），能读审计
      const approveByApprover = await call(s.base, 'POST', '/api/approvals/x/accept', {
        cookie: approver.cookie,
        csrf: approver.csrf,
        body: {},
      });
      assert.equal(approveByApprover.status, 404);
      const audit = await call(s.base, 'GET', '/api/audit', { cookie: approver.cookie });
      assert.equal(audit.status, 200);
      const actions = (audit.body.entries as Array<{ action: string }>).map((e) => e.action);
      assert.ok(actions.includes('auth.login'));
      assert.ok(actions.includes('label.save'));
      assert.ok(actions.includes('asset.save'));
    } finally {
      await s.close();
      for (const k of Object.values(ENVS)) delete process.env[k];
    }
  });

  it('Bearer 显式凭据不要求 CSRF；旧单 key 兼容为 legacy(approver)', async () => {
    process.env.HARNESS_CTL_LEGACY = 'legacy-secret';
    const s = await serve(makeProject(), { apiKeyEnv: 'HARNESS_CTL_LEGACY' });
    try {
      assert.equal((await call(s.base, 'GET', '/api/reports')).status, 401);
      const read = await call(s.base, 'GET', '/api/reports', { token: 'legacy-secret' });
      assert.equal(read.status, 200);

      // 旧 key 直接当 Bearer 写（无需 CSRF）
      const put = await call(s.base, 'PUT', '/api/judge-gold', {
        token: 'legacy-secret',
        body: { fingerprint: null, entries: [] },
      });
      assert.equal(put.status, 200);

      const sess = await login(s.base, 'legacy-secret');
      assert.equal(sess.user, 'legacy');
      assert.equal(sess.role, 'approver');
    } finally {
      await s.close();
      delete process.env.HARNESS_CTL_LEGACY;
    }
  });

  it('审计：坏行跳过并计数；配置了 server.users 但 token 环境变量为空 ⇒ 拒绝启动', async () => {
    process.env.HARNESS_CTL_APPROVER = 'tok-approver';
    const root = makeProject({
      server: { users: [{ name: 'ada', role: 'approver', tokenEnv: 'HARNESS_CTL_APPROVER' }] },
    });
    const s = await serve(root);
    try {
      const sess = await login(s.base, 'tok-approver');
      await call(s.base, 'PUT', '/api/judge-gold', {
        cookie: sess.cookie,
        csrf: sess.csrf,
        body: { fingerprint: null, entries: [] },
      });
      appendFileSync(join(root, '.workspace', 'audit', 'actions.jsonl'), '{坏行\n', 'utf8');
      const audit = await call(s.base, 'GET', '/api/audit', { token: 'tok-approver' });
      assert.equal(audit.status, 200);
      assert.equal(audit.body.badLines, 1);
      assert.equal(audit.body.total, 2);
      const lines = readFileSync(join(root, '.workspace', 'audit', 'actions.jsonl'), 'utf8')
        .trim()
        .split('\n');
      assert.equal(lines.length, 3);
    } finally {
      await s.close();
      delete process.env.HARNESS_CTL_APPROVER;
    }

    // token 环境变量为空 ⇒ 启动拒绝（空 token 不能退化成「不用鉴权」）
    const root2 = makeProject({
      server: { users: [{ name: 'ada', role: 'approver', tokenEnv: 'HARNESS_CTL_MISSING' }] },
    });
    delete process.env.HARNESS_CTL_MISSING;
    await assert.rejects(
      () => serve(root2),
      (e: unknown) => e instanceof Error && /HARNESS_CTL_MISSING/.test(e.message),
    );
  });
});
