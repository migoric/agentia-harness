import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../../src/config/index.ts';
import {
  acceptLevelOf,
  fileHash,
  listApprovals,
  readApproval,
  removeApproval,
  writeApproval,
} from '../../src/rsi/accept/approval.ts';
import type { AssetPatch, Proposal } from '../../src/rsi/types.ts';

/**
 * 审批队列（`--require-approval`）。
 *
 * 它与 `record/pending.ts` 是**两件不同的事**：那个是崩溃安全带（候选已写盘、
 * 验证未完成），这个是审批队列（验证已过、等人点头）。这里测的是队列本身的
 * 四条性质：级别取最高、记录能原样取回、指纹能证明「批准的是哪一版」、删了就不再出现。
 */
function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-approval-'));
  writeFileSync(join(root, 'harness.config.json'), JSON.stringify({ appName: 'a' }), 'utf8');
  return root;
}

const patch = (over: Partial<AssetPatch> = {}): AssetPatch => ({
  target: 'agent:main',
  before: '你是执行者。',
  after: '你是执行者，先看日志。',
  ...over,
});

const proposal = (over: Partial<AssetPatch> = {}): Proposal => ({
  id: 'p-1796000000000-0',
  modeId: 'm1',
  kind: 'omission',
  rationale: '缺一步',
  patch: patch(over),
  layer: 'L1',
});

describe('审批队列', () => {
  it('级别取补丁里**最高**的那一级（同时改 description 与 model ⇒ L3）', () => {
    assert.equal(acceptLevelOf(patch()), 0);
    assert.equal(acceptLevelOf(patch({ settings: { description: '新描述' } })), 1);
    assert.equal(acceptLevelOf(patch({ settings: { tools: '[a]' } })), 2);
    assert.equal(acceptLevelOf(patch({ settings: { description: 'x', model: 'other' } })), 3);
    // 退役一份技能 = 改变「这个能力还在不在」，按 L2 计
    assert.equal(acceptLevelOf(patch({ ablate: true })), 2);
  });

  it('写进去能原样读回来（提案、目标、指纹、门理由都在）', () => {
    const config = loadConfig(project());
    const p = proposal({ settings: { model: 'claude-opus-5' } });
    const rec = writeApproval(config, {
      proposal: p,
      level: 3,
      reason: '门：通过（+33.3pt）',
      file: '/tmp/x/agents/main.md',
      fileText: '你是执行者。',
    });

    const back = readApproval(config, rec.id);
    assert.equal(back.target, 'agent:main');
    assert.equal(back.level, 3);
    assert.equal(back.reason, '门：通过（+33.3pt）');
    assert.equal(back.beforeHash, fileHash('你是执行者。'));
    assert.equal(back.proposal.patch.after, p.patch.after);
    assert.equal(listApprovals(config).records.length, 1);
  });

  it('删掉之后既不在列表里，也读不出来（不会幽灵审批）', () => {
    const config = loadConfig(project());
    const rec = writeApproval(config, {
      proposal: proposal(),
      level: 2,
      reason: 'r',
      file: '/tmp/x/agents/main.md',
      fileText: '你是执行者。',
    });
    removeApproval(config, rec.id);
    assert.deepEqual(listApprovals(config), { records: [], corrupt: 0 });
    assert.throws(() => readApproval(config, rec.id), /没有待批记录/);
  });

  it('id 里的路径字符被转义：模型给什么都不能拼出目录穿越', () => {
    const config = loadConfig(project());
    const rec = writeApproval(config, {
      proposal: { ...proposal(), id: '../../etc/passwd' },
      level: 2,
      reason: 'r',
      file: '/tmp/x/agents/main.md',
      fileText: 'x',
    });
    assert.equal(readApproval(config, '../../etc/passwd').id, '../../etc/passwd');
    assert.equal(rec.id, '../../etc/passwd');
    // 目录里只有一个文件，且没有在 approvals/ 之外产生任何东西
    assert.equal(listApprovals(config).records.length, 1);
  });

  it('坏记录不挡整个队列：算进 corrupt，好记录照样读出来', () => {
    const config = loadConfig(project());
    writeApproval(config, {
      proposal: proposal(),
      level: 2,
      reason: 'r',
      file: '/tmp/x/agents/main.md',
      fileText: 'x',
    });
    writeFileSync(join(config.workspaceDir, 'rsi', 'approvals', 'broken.json'), '{半截', 'utf8');
    const read = listApprovals(config);
    assert.equal(read.records.length, 1);
    assert.equal(read.corrupt, 1);
  });
});
