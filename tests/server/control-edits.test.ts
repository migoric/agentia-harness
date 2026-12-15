import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { call, makeProject, serve } from './control-helpers.ts';

/** 操作面用例与资产编辑：列表/详情/校验预览/指纹乐观锁/保存后刷新运行时快照/回流 */
const CASE_TEXT =
  '---\nname: beta\nsplit: train\nexpect_ok: true\nexpect_contains: hi\n---\n\n新任务\n';

function caseOf(body: Record<string, unknown>): {
  cases: Array<{ name: string; split: string }>;
  drafts: unknown[];
} {
  return body as unknown as { cases: Array<{ name: string; split: string }>; drafts: unknown[] };
}

describe('操作面 /api/cases', () => {
  it('列表 / 详情 / 预览（校验 + diff）/ 指纹乐观锁 / 新建与重名冲突', async () => {
    const root = makeProject();
    const s = await serve(root);
    try {
      const list = await call(s.base, 'GET', '/api/cases');
      assert.equal(list.status, 200);
      const parsed = caseOf(list.body);
      assert.deepEqual(
        parsed.cases.map((c) => c.name),
        ['a'],
      );
      assert.equal(parsed.cases[0]?.split, 'train');
      assert.deepEqual(parsed.drafts, []);

      const detail = await call(s.base, 'GET', '/api/cases/a');
      assert.equal(detail.status, 200);
      assert.equal(detail.body.name, 'a');
      assert.equal(detail.body.file, 'evals/a.md');
      assert.match(String(detail.body.text), /打个招呼/);
      const fp = String(detail.body.fingerprint);
      assert.equal((await call(s.base, 'GET', '/api/cases/nope')).status, 404);

      const edited = `${String(detail.body.text)}补充要求\n`;
      const preview = await call(s.base, 'POST', '/api/cases/preview', {
        body: { name: 'a', text: edited },
      });
      assert.equal(preview.status, 200);
      assert.equal(preview.body.ok, true);
      const diff = preview.body.diff as { changed: boolean; added: number; removed: number };
      assert.equal(diff.changed, true);
      assert.equal(diff.added, 1);
      assert.equal(diff.removed, 0);

      const badPreview = await call(s.base, 'POST', '/api/cases/preview', {
        body: { name: 'a', text: '---\nname: a\nexpect_ok: maybe\n---\n\nx\n' },
      });
      assert.equal(badPreview.status, 200);
      assert.equal(badPreview.body.ok, false);
      assert.ok((badPreview.body.errors as string[]).length > 0);

      // 新用例名非法 / 预览新用例合法
      assert.equal(
        (
          await call(s.base, 'POST', '/api/cases/preview', {
            body: { name: 'bad name!', text: CASE_TEXT },
          })
        ).status,
        400,
      );
      const newPreview = await call(s.base, 'POST', '/api/cases/preview', {
        body: { name: 'beta', text: CASE_TEXT },
      });
      assert.equal(newPreview.status, 200);
      assert.equal(newPreview.body.ok, true);
      assert.deepEqual(newPreview.body.names, ['beta']);

      // 保存：旧指纹 409；正确指纹写入且指纹更新
      const stale = await call(s.base, 'PUT', '/api/cases/a', {
        body: { text: edited, fingerprint: 'stale' },
      });
      assert.equal(stale.status, 409);
      assert.equal(stale.body.code, 'control.conflict');
      const saved = await call(s.base, 'PUT', '/api/cases/a', {
        body: { text: edited, fingerprint: fp },
      });
      assert.equal(saved.status, 200);
      assert.equal(saved.body.name, 'a');
      assert.notEqual(saved.body.fingerprint, fp);
      assert.equal(readFileSync(join(root, 'evals', 'a.md'), 'utf8'), edited);

      // 校验失败不写盘
      const badSave = await call(s.base, 'PUT', '/api/cases/a', {
        body: {
          text: '---\nname: a\nexpect_ok: maybe\n---\n\nx\n',
          fingerprint: String(saved.body.fingerprint),
        },
      });
      assert.equal(badSave.status, 400);
      assert.equal(readFileSync(join(root, 'evals', 'a.md'), 'utf8'), edited);

      // 新建；同名再建 409；跨文件重名在预览里报错
      const created = await call(s.base, 'POST', '/api/cases', {
        body: { name: 'beta', text: CASE_TEXT },
      });
      assert.equal(created.status, 200);
      assert.equal(created.body.created, true);
      assert.equal(created.body.file, 'evals/beta.md');
      const dup = await call(s.base, 'POST', '/api/cases', {
        body: { name: 'beta', text: CASE_TEXT },
      });
      assert.equal(dup.status, 409);
      writeFileSync(
        join(root, 'evals', 'b.md'),
        '---\nname: a\nexpect_ok: true\n---\n\n撞名字\n',
        'utf8',
      );
      const clash = await call(s.base, 'POST', '/api/cases/preview', {
        body: { name: 'b', text: '---\nname: a\nexpect_ok: true\n---\n\n撞名字\n' },
      });
      assert.equal(clash.status, 200);
      assert.equal(clash.body.ok, false);
      assert.match((clash.body.errors as string[]).join('\n'), /重名/);
    } finally {
      await s.close();
    }
  });

  it('失败 trace 一键回流；重名 409；promote 无草稿 404', async () => {
    const root = makeProject();
    const traceId = 'abc12345-dead-beef-0000-000000000001';
    const trace = {
      traceId,
      rootSpanId: 's0',
      status: 'error',
      spans: [
        {
          spanId: 's0',
          traceId,
          parentSpanId: null,
          kind: 'run',
          name: 'harness',
          startedAt: 1,
          status: 'error',
          attributes: { stop_reason: 'max_tokens' },
          events: [],
        },
      ],
      totalUsage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      },
    };
    mkdirSync(join(root, '.workspace'), { recursive: true });
    writeFileSync(join(root, '.workspace', 'traces.jsonl'), `${JSON.stringify(trace)}\n`, 'utf8');
    const s = await serve(root);
    try {
      // 不给 task：trace 里没有任务原文，要求栏里明说（400 而不是瞎猜一个）
      const noTask = await call(s.base, 'POST', '/api/cases/harvest', {
        body: { traceId },
      });
      assert.equal(noTask.status, 400);
      assert.match(String(noTask.body.error), /task 或 fromReport/);

      const made = await call(s.base, 'POST', '/api/cases/harvest', {
        body: { traceId, task: '把这段话压成三条要点', name: 'harv' },
      });
      assert.equal(made.status, 200);
      assert.equal(made.body.name, 'harv');
      assert.equal(made.body.file, 'evals/harv.md');
      assert.match(String(made.body.text), /expect_ok: true/);
      assert.match(readFileSync(join(root, 'evals', 'harv.md'), 'utf8'), /把这段话压成三条要点/);

      // 已存在同名用例 → 不覆盖
      const again = await call(s.base, 'POST', '/api/cases/harvest', {
        body: { traceId, task: '另一件事', name: 'harv' },
      });
      assert.equal(again.status, 409);

      const short = await call(s.base, 'POST', '/api/cases/harvest', { body: { traceId: 'zzz' } });
      assert.equal(short.status, 404);

      const promote = await call(s.base, 'POST', '/api/cases/promote', { body: { name: 'nope' } });
      assert.equal(promote.status, 404);
      assert.equal(promote.body.code, 'control.not_found');
    } finally {
      await s.close();
    }
  });
});

describe('操作面 /api/assets', () => {
  it('列表 / 详情 / 校验预览 / 指纹乐观锁 / 保存后刷新进程快照', async () => {
    const root = makeProject();
    const s = await serve(root);
    try {
      const before = await call(s.base, 'GET', '/health');
      const assets = await call(s.base, 'GET', '/api/assets');
      assert.equal(assets.status, 200);
      const list = assets.body.assets as Array<{ target: string; kind: string; name: string }>;
      assert.deepEqual(
        list.map((a) => a.target),
        ['agent:main'],
      );
      assert.equal(list[0]?.kind, 'agent');

      const detail = await call(s.base, 'GET', '/api/assets/agent%3Amain');
      assert.equal(detail.status, 200);
      assert.equal(detail.body.target, 'agent:main');
      assert.equal(detail.body.file, 'agents/main.md');
      const fp = String(detail.body.fingerprint);
      const text = String(detail.body.text);

      const next = text.replace('你是执行者。', '你是执行者，先看日志。');
      const preview = await call(s.base, 'POST', '/api/assets/preview', {
        body: { target: 'agent:main', text: next },
      });
      assert.equal(preview.status, 200);
      assert.equal(preview.body.ok, true);
      assert.equal((preview.body.diff as { changed: boolean }).changed, true);

      const broken = await call(s.base, 'POST', '/api/assets/preview', {
        body: { target: 'agent:main', text: '---\nname: main\nversion: 1\n---\n\n没有描述\n' },
      });
      assert.equal(broken.status, 200);
      assert.ok((broken.body.errors as string[]).length > 0, '缺 description 应校验失败');

      const stale = await call(s.base, 'PUT', '/api/assets/agent%3Amain', {
        body: { text: next, fingerprint: 'stale' },
      });
      assert.equal(stale.status, 409);
      assert.equal(stale.body.code, 'control.conflict');

      const badSave = await call(s.base, 'PUT', '/api/assets/agent%3Amain', {
        body: { text: '---\nname: main\nversion: 1\n---\n\n没有描述\n', fingerprint: fp },
      });
      assert.equal(badSave.status, 400);
      assert.equal(readFileSync(join(root, 'agents', 'main.md'), 'utf8'), text);

      const saved = await call(s.base, 'PUT', '/api/assets/agent%3Amain', {
        body: { text: next, fingerprint: fp },
      });
      assert.equal(saved.status, 200);
      assert.notEqual(saved.body.fingerprint, fp);
      assert.equal(readFileSync(join(root, 'agents', 'main.md'), 'utf8'), next);

      // 保存后进程快照已刷新：/health 不再报 drift
      const after = await call(s.base, 'GET', '/health');
      assert.notEqual(after.body.assets, before.body.assets);
      assert.equal(after.body.assetsOnDisk, after.body.assets);
      assert.equal(after.body.assetDrift, false);

      assert.equal((await call(s.base, 'GET', '/api/assets/agent%3Anope')).status, 404);
    } finally {
      await s.close();
    }
  });
});
