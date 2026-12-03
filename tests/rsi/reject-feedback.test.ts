import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scriptedClient } from '@migor/agentia';
import { discoverAssets } from '../../src/assets/discover.ts';
import { loadConfig } from '../../src/config/index.ts';
import { runCycle } from '../../src/rsi/loop.ts';
import type { Proposal } from '../../src/rsi/types.ts';

/**
 * 留出集拒绝之后的两件事：**提前收工**与**回流成 train**。
 *
 * 两件事都只在这一刻发生，也都在这一刻容易被做错：
 * - 早停跳过的那条必须记成 `skipReason: 'decided'`，否则门会判 `incomplete`
 *   并建议「加预算重跑」—— 而重跑得到的是同一个结论；
 * - 回流必须只动被抓到的那一条的 `split` / `phase`，正文一个字不动，否则
 *   「回流」就变成了「换了一条用例」。
 */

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

function project(): { root: string; evals: string } {
  const root = mkdtempSync(join(tmpdir(), 'harness-reject-'));
  const evals = join(root, 'evals');
  const w = (rel: string, text: string): void => {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text, 'utf8');
  };
  w('agents/main.md', '---\nname: main\nversion: 1\ndescription: 主 agent\n---\n你是执行者。\n');
  w('evals/a-train.md', '---\nname: a-train\nexpect_contains: 结论\n---\n任务甲：判断合格\n');
  // 两条同一批的留出用例。按名字排序 h1 先跑 —— 它塌掉之后 h2 不该再花钱
  w(
    'evals/h1-holdout.md',
    '---\nname: h1-holdout\nsplit: holdout\nphase: 1\nexpect_contains: 保留\n---\n任务乙：保留摘要\n',
  );
  w(
    'evals/h2-holdout.md',
    '---\nname: h2-holdout\nsplit: holdout\nphase: 1\nexpect_contains: 保留\n---\n任务丙：保留原文\n',
  );
  return { root, evals };
}

function cycle(root: string, asked: { task: string; patched: boolean }[]) {
  const config = loadConfig(root);
  const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
  const agent = assets.agents[0];
  assert.ok(agent !== undefined);
  const step = (params: unknown) => {
    const p = params as { system?: string | Array<{ text?: string }>; messages?: unknown };
    const system =
      typeof p.system === 'string'
        ? p.system
        : (p.system ?? []).map((b) => b.text ?? '').join('\n');
    const message = JSON.stringify(p.messages ?? []);
    const patched = system.includes('结论：必需');
    for (const task of ['任务甲', '任务乙', '任务丙']) {
      if (message.includes(task)) asked.push({ task, patched });
    }
    if (message.includes('任务甲')) return endTurn(patched ? '结论：合格' : '不合格');
    // 候选下两条留出用例都挂：任何一条先跑都会塌
    if (patched) return endTurn('不合格');
    return endTurn('保留摘要');
  };
  const proposals: Proposal[] = [
    {
      id: 'p-reject',
      modeId: 'm',
      kind: 'wrong_answer',
      rationale: 'train 失败，收紧输出格式',
      layer: 'L1',
      patch: {
        target: 'agent:main',
        before: agent.body,
        after: '你是执行者。回答必须以「结论：必需」开头。',
      },
    },
  ];
  return runCycle({
    config,
    assets,
    client: scriptedClient(Array.from({ length: 60 }, () => step)),
    repeat: 3,
    proposer: { propose: async () => ({ proposals, cost: { usd: undefined, known: true } }) },
  });
}

describe('留出集拒了之后：判拒即停 + 回流成 train', () => {
  it('首条塌掉就收工，剩下的用例一次模型调用都不发生', async () => {
    const { root } = project();
    const asked: { task: string; patched: boolean }[] = [];
    const result = await cycle(root, asked);
    const h = result.verified[0]?.holdout;
    assert.ok(h !== undefined);
    assert.equal(h.stoppedEarly, 'h1-holdout', '结论由第一条定下');
    assert.equal(h.candidate.skipped, 1, 'h2 被跳过');
    assert.equal(h.candidate.skipReason, 'decided', '原因不是「预算耗尽」');
    assert.equal(result.verified[0]?.holdout?.gate.ok, false);
    assert.equal(result.verified[0]?.holdout?.gate.code, 'case_regression');
    assert.match(result.verified[0]?.holdout?.gate.reason ?? '', /提前收工/);
    assert.equal(
      asked.filter((a) => a.task === '任务丙' && a.patched).length,
      0,
      '候选阶段一次都不该问任务丙（h2）—— 那正是早停省下来的钱',
    );
    assert.equal(
      asked.filter((a) => a.task === '任务丙').length,
      3,
      '基线仍然跑满 3 次：早停只省候选侧，不改基线的口径',
    );
  });

  it('被抓到的那条转成 train，没抓到的留在留出集里', async () => {
    const { root, evals } = project();
    const result = await cycle(root, []);
    const h1 = readFileSync(join(evals, 'h1-holdout.md'), 'utf8');
    const h2 = readFileSync(join(evals, 'h2-holdout.md'), 'utf8');
    assert.doesNotMatch(h1, /split:\s*holdout/, 'h1 已经不是留出集了');
    assert.doesNotMatch(h1, /phase:\s*1/);
    assert.match(h1, /任务乙：保留摘要/, '正文一个字不动 —— 动它就不是回流，是换了一条用例');
    assert.match(h2, /split:\s*holdout/, 'h2 没被抓到，留在原处');
    assert.match(
      result.verified[0]?.holdout?.gate.reason ?? '',
      /转成 train（h1-holdout）/,
      '理由里要说清这一批用完之后变成了什么',
    );
  });
});
