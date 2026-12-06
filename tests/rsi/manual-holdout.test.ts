import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scriptedClient } from '@migor/agentia';
import { discoverAssets } from '../../src/assets/discover.ts';
import { acceptFrom } from '../../src/cli/commands/rsi/manual.ts';
import { loadConfig } from '../../src/config/index.ts';
import { readJournal } from '../../src/rsi/accept/accept.ts';
import { readHoldoutUses } from '../../src/rsi/verify/holdout-batch.ts';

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

function setup(): { root: string; agentPath: string; proposalPath: string; before: string } {
  const root = mkdtempSync(join(tmpdir(), 'harness-manual-holdout-'));
  const w = (rel: string, text: string): void => {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text, 'utf8');
  };
  w('agents/main.md', '---\nname: main\nversion: 1\ndescription: 主 agent\n---\n你是执行者。\n');
  w('evals/a-train.md', '---\nname: a-train\nexpect_contains: 结论\n---\n任务甲：判断合格\n');
  w(
    'evals/b-holdout.md',
    '---\nname: b-holdout\nsplit: holdout\nexpect_contains: 保留\n---\n任务乙：保留摘要\n',
  );
  const config = loadConfig(root);
  const agent = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir }).agents[0];
  assert.ok(agent !== undefined);
  const proposalPath = join(root, 'proposal.json');
  writeFileSync(
    proposalPath,
    JSON.stringify({
      id: 'p-manual-holdout',
      modeId: 'm',
      kind: 'wrong_answer',
      rationale: '手写提案也要过留出集',
      manifest: {
        evidence: ['case:a-train'],
        hypothesis: '格式不稳',
        prediction: 'a-train 应转为通过',
        risk: '可能影响摘要任务',
      },
      layer: 'L1',
      patch: {
        target: 'agent:main',
        before: agent.body,
        after: '你是执行者。回答必须以「结论：必需」开头。',
      },
    }),
  );
  return { root, agentPath: agent.path, proposalPath, before: agent.body };
}

/** 基线 2 条 + 候选 train 1 条 + 候选 holdout 1 条 */
function client(holdoutRegresses: boolean) {
  const step = (params: unknown) => {
    const p = params as { system?: string | Array<{ text?: string }>; messages?: unknown };
    const system =
      typeof p.system === 'string'
        ? p.system
        : (p.system ?? []).map((b) => b.text ?? '').join('\n');
    const message = JSON.stringify(p.messages ?? []);
    const patched = system.includes('结论：必需');
    if (message.includes('任务甲')) return endTurn(patched ? '结论：合格' : '不合格');
    if (message.includes('任务乙')) {
      return endTurn(patched && holdoutRegresses ? '不合格' : '保留摘要');
    }
    throw new Error(`未知任务：${message}`);
  };
  return scriptedClient(Array.from({ length: 4 }, () => step));
}

describe('rsi accept --from 的留出集路径', () => {
  it('留出集退步时退出码 1、源文件与 journal 都不动', async () => {
    const { root, agentPath, proposalPath } = setup();
    const original = readFileSync(agentPath, 'utf8');
    const ctx = {
      root,
      config: loadConfig(root),
      flags: { from: proposalPath } as const,
      agent: undefined,
      needsModel: true,
    };
    const code = await acceptFrom(ctx, client(true));
    assert.equal(code, 1);
    assert.equal(readFileSync(agentPath, 'utf8'), original);
    assert.equal(readJournal(loadConfig(root)).length, 0);
  });

  it('留出集否决也记消耗账、也回流用例（与自动路径同一条纪律）', async () => {
    const { root, proposalPath } = setup();
    const ctx = {
      root,
      config: loadConfig(root),
      flags: { from: proposalPath } as const,
      agent: undefined,
      needsModel: true,
    };
    const code = await acceptFrom(ctx, client(true));
    assert.equal(code, 1);
    // 消耗与结果无关：不记的话，同一批留出集能被同一族提案无限次复用
    const uses = readHoldoutUses(loadConfig(root));
    assert.equal(uses.length, 1, '被否决的验证也必须写进消耗账');
    assert.equal(uses[0]?.passed, false);
    assert.deepEqual(uses[0]?.cases, ['b-holdout']);
    // 抓到的用例回流成 train：下一轮提案必须同时满足它
    const holdoutFile = readFileSync(join(root, 'evals', 'b-holdout.md'), 'utf8');
    assert.doesNotMatch(holdoutFile, /^split: holdout/m);
  });

  it('分批留出集：基线跟着批次收窄，不报「用例集不一致」', async () => {
    // 真机 2026-12-06：手写路径把整份留出集当基线、候选只跑一批，于是门先报
    // `case_set_changed`（「仅基线有 hold01、hold04…」）—— 在分批留出集上**永远过不了**，
    // 而自动路径一直是对的（`runHoldoutStage` 用 `subsetReport` 收窄过）
    const root = mkdtempSync(join(tmpdir(), 'harness-manual-batch-'));
    const w = (rel: string, text: string): void => {
      const p = join(root, rel);
      mkdirSync(join(p, '..'), { recursive: true });
      writeFileSync(p, text, 'utf8');
    };
    w('agents/main.md', '---\nname: main\nversion: 1\ndescription: 主 agent\n---\n你是执行者。\n');
    w('evals/a-train.md', '---\nname: a-train\nexpect_contains: 结论\n---\n任务甲\n');
    w(
      'evals/b1.md',
      '---\nname: b1\nsplit: holdout\nphase: 1\nexpect_contains: 保留\n---\n任务乙\n',
    );
    w(
      'evals/b2.md',
      '---\nname: b2\nsplit: holdout\nphase: 2\nexpect_contains: 保留\n---\n任务丙\n',
    );
    const agent = discoverAssets({
      skills: loadConfig(root).skillsDir,
      agents: loadConfig(root).agentsDir,
    }).agents[0];
    assert.ok(agent !== undefined);
    const proposalPath = join(root, 'proposal.json');
    writeFileSync(
      proposalPath,
      JSON.stringify({
        id: 'p-manual-batch',
        modeId: 'm',
        kind: 'wrong_answer',
        rationale: '分批留出集也要能验',
        layer: 'L1',
        patch: {
          target: 'agent:main',
          before: agent.body,
          after: '你是执行者。回答必须以「结论：必需」开头。',
        },
      }),
      'utf8',
    );
    const step = (params: unknown) => {
      const p = params as { system?: string | Array<{ text?: string }>; messages?: unknown };
      const system =
        typeof p.system === 'string'
          ? p.system
          : (p.system ?? []).map((b) => b.text ?? '').join('\n');
      const message = JSON.stringify(p.messages ?? []);
      if (message.includes('任务甲'))
        return endTurn(system.includes('结论：必需') ? '结论：合格' : '不合格');
      return endTurn('保留摘要');
    };
    const ctx = {
      root,
      config: loadConfig(root),
      flags: { from: proposalPath } as const,
      agent: undefined,
      needsModel: true,
    };
    const code = await acceptFrom(ctx, scriptedClient(Array.from({ length: 8 }, () => step)));
    assert.equal(code, 0, '基线收窄到这一批之后门才会放行');
    assert.match(readFileSync(agent.path, 'utf8'), /结论：必需/);
  });

  it('留出集通过才落盘，清单随手写提案进 journal', async () => {
    const { root, agentPath, proposalPath } = setup();
    const ctx = {
      root,
      config: loadConfig(root),
      flags: { from: proposalPath } as const,
      agent: undefined,
      needsModel: true,
    };
    const code = await acceptFrom(ctx, client(false));
    assert.equal(code, 0);
    assert.match(readFileSync(agentPath, 'utf8'), /结论：必需/);
    const entries = readJournal(loadConfig(root));
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.manifest?.prediction, 'a-train 应转为通过');
  });
});
