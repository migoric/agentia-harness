import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../../src/config/index.ts';
import { writeApproval } from '../../src/rsi/accept/approval.ts';
import type { Proposal } from '../../src/rsi/types.ts';
import { call, makeProject, serve } from './control-helpers.ts';

/** 审批面：待批列表（含指纹漂移）/ 批准落盘并刷新快照 / 拒绝 / 漂移 409 */
function proposal(id: string, before: string, after: string): Proposal {
  return {
    id,
    modeId: 'm1',
    kind: 'omission',
    rationale: '缺一步',
    patch: { target: 'agent:main', before, after },
    layer: 'L1',
  };
}

function pending(root: string, id: string): void {
  const config = loadConfig(root);
  const file = join(root, 'agents', 'main.md');
  const text = readFileSync(file, 'utf8');
  writeApproval(config, {
    proposal: proposal(id, '你是执行者。', '你是执行者，先看日志。'),
    level: 3,
    reason: '门：通过（+10pt）',
    file,
    fileText: text,
  });
}

describe('操作面 /api/approvals', () => {
  it('列表含相对路径与漂移判定；批准落盘后从待批消失且刷新 /health 快照', async () => {
    const root = makeProject();
    pending(root, 'p-1');
    const s = await serve(root);
    try {
      const list = await call(s.base, 'GET', '/api/approvals');
      assert.equal(list.status, 200);
      const records = list.body.records as Array<{
        id: string;
        target: string;
        level: number;
        file: string;
        stale: boolean;
        reason: string;
      }>;
      assert.equal(records.length, 1);
      const rec = records[0];
      assert.equal(rec?.id, 'p-1');
      assert.equal(rec?.target, 'agent:main');
      assert.equal(rec?.level, 3);
      assert.equal(rec?.file, 'agents/main.md');
      assert.equal(rec?.stale, false);
      assert.equal(rec?.reason, '门：通过（+10pt）');
      assert.equal(list.body.workerRunning, false);

      const accepted = await call(s.base, 'POST', '/api/approvals/p-1/accept', {
        body: { note: '看过了' },
      });
      assert.equal(accepted.status, 200);
      assert.equal(accepted.body.accepted, 'p-1');
      assert.equal(accepted.body.target, 'agent:main');
      assert.equal(accepted.body.level, 3);
      const text = readFileSync(join(root, 'agents', 'main.md'), 'utf8');
      assert.match(text, /你是执行者，先看日志。/);

      const after = await call(s.base, 'GET', '/api/approvals');
      assert.deepEqual(after.body.records, []);
      const health = await call(s.base, 'GET', '/health');
      assert.equal(health.body.assetsOnDisk, health.body.assets);
      assert.equal(health.body.assetDrift, false);

      // 已批准的 id 再批准 → 404（不会重复采纳）
      const again = await call(s.base, 'POST', '/api/approvals/p-1/accept', { body: {} });
      assert.equal(again.status, 404);
      assert.equal(again.body.code, 'control.not_found');
    } finally {
      await s.close();
    }
  });

  it('拒绝：移除待批记录但不改文件；指纹漂移后批准 409', async () => {
    const root = makeProject();
    pending(root, 'p-rej');
    const s = await serve(root);
    try {
      const rejected = await call(s.base, 'POST', '/api/approvals/p-rej/reject', {
        body: { reason: '不建议' },
      });
      assert.equal(rejected.status, 200);
      assert.equal(rejected.body.rejected, 'p-rej');
      assert.deepEqual((await call(s.base, 'GET', '/api/approvals')).body.records, []);
      assert.doesNotMatch(readFileSync(join(root, 'agents', 'main.md'), 'utf8'), /先看日志/);

      // 漂移：批准之后文件被手改 ⇒ 不按旧候选覆盖
      pending(root, 'p-stale');
      const before = await call(s.base, 'GET', '/api/approvals');
      const rec = (before.body.records as Array<{ stale: boolean }>)[0];
      assert.equal(rec?.stale, false);
      writeFileSync(
        join(root, 'agents', 'main.md'),
        '---\nname: main\nversion: 1\ndescription: 主 agent\n---\n有人手改过了。\n',
        'utf8',
      );
      const drifted = await call(s.base, 'GET', '/api/approvals');
      const rec2 = (drifted.body.records as Array<{ stale: boolean }>)[0];
      assert.equal(rec2?.stale, true);

      const conflict = await call(s.base, 'POST', '/api/approvals/p-stale/accept', { body: {} });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.code, 'control.conflict');
      assert.match(readFileSync(join(root, 'agents', 'main.md'), 'utf8'), /有人手改过了。/);

      // 拒绝一个不存在的 id → 404
      const missing = await call(s.base, 'POST', '/api/approvals/nope/reject', { body: {} });
      assert.equal(missing.status, 404);
    } finally {
      await s.close();
    }
  });
});
