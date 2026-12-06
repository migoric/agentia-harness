/**
 * 手写提案被门拒时，必须留下可审计的痕迹。
 *
 * 真机 2026-12-06 04:22Z 的读数：`rsi accept --from` 送进一条已知会回归的补丁，
 * 门如实 BLOCK（`hold03-xinyuan-same-day` 变失败），但命令在这之后直接返回 1 ——
 * cycle、journal、账本三处都没有记录。结果是「门拒的提案要变成教训」这条只对自动
 * 路径成立：人手动试十条错方向，账本一条都学不到。
 *
 * 反过来也测：**采纳成功的路径不能因为这次改造多写一份记录**（否则 `rsi regress`
 * 会在两条记录里挑基准）。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scriptedClient } from '@migor/agentia';
import { discoverAssets } from '../../src/assets/discover.js';
import { acceptFrom } from '../../src/cli/commands/rsi/manual.js';
import { loadConfig } from '../../src/config/index.js';
import { readJournal } from '../../src/rsi/accept/accept.js';
import { readCycles } from '../../src/rsi/record/cycles.js';
import { readLedger } from '../../src/rsi/record/ledger.js';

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

/** 两条 train 用例：补丁修好甲、打坏乙 —— 正是历史那 5 条同形回归的形状 */
function setup(): { root: string; agentPath: string; proposalPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'harness-manual-reject-'));
  const w = (rel: string, text: string): void => {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text, 'utf8');
  };
  w('agents/main.md', '---\nname: main\nversion: 1\ndescription: 主 agent\n---\n你是执行者。\n');
  w('evals/t1.md', '---\nname: t1\nexpect_contains: 甲答案\n---\n任务甲：请作答。\n');
  w('evals/t2.md', '---\nname: t2\nexpect_contains: 乙答案\n---\n任务乙：请作答。\n');
  const config = loadConfig(root);
  const agent = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir }).agents[0];
  assert.ok(agent !== undefined);
  const proposalPath = join(root, 'proposal.json');
  writeFileSync(
    proposalPath,
    JSON.stringify({
      id: 'p-manual-reject',
      modeId: 'm',
      kind: 'wrong_answer',
      rationale: '手写提案被门拒时也要留记录',
      manifest: {
        evidence: ['case:t1'],
        hypothesis: '甲任务的指令缺失',
        prediction: 't1 应转为通过',
        risk: '可能打坏 t2',
      },
      layer: 'L1',
      patch: {
        target: 'agent:main',
        before: agent.body,
        after: '你是执行者。只答甲。',
      },
    }),
  );
  return { root, agentPath: agent.path, proposalPath };
}

/** 基线：t1 错、t2 对；候选（带「只答甲」）：t1 对、t2 错 */
function client(): ReturnType<typeof scriptedClient> {
  let n = 0;
  const step = (params: unknown) => {
    n += 1;
    const p = params as { system?: string | Array<{ text?: string }> };
    const system =
      typeof p.system === 'string'
        ? p.system
        : (p.system ?? []).map((b) => b.text ?? '').join('\n');
    const patched = system.includes('只答甲');
    // 调用顺序：基线 t1、基线 t2、候选 t1、候选 t2
    if (n % 2 === 1) return endTurn(patched ? '甲答案' : '不知道');
    return endTurn(patched ? '不知道' : '乙答案');
  };
  return scriptedClient(Array.from({ length: 4 }, () => step));
}

describe('rsi accept --from 被门拒', () => {
  it('写一份轮次记录，账本判 not_realized（不是悄悄返回 1）', async () => {
    const { root, agentPath, proposalPath } = setup();
    const original = readFileSync(agentPath, 'utf8');
    const ctx = {
      root,
      config: loadConfig(root),
      flags: { from: proposalPath } as const,
      agent: undefined,
      needsModel: true,
    };
    const code = await acceptFrom(ctx, client());

    assert.equal(code, 1);
    assert.equal(readFileSync(agentPath, 'utf8'), original, '被拒就不许动源文件');
    assert.equal(readJournal(loadConfig(root)).length, 0, '被拒不落 journal');

    const cycles = readCycles(loadConfig(root));
    assert.equal(cycles.length, 1, '被拒也要有轮次记录');
    const verified = cycles[0]?.verified[0];
    assert.equal(verified?.gate.ok, false, '记录里必须留着门的结论');
    assert.equal(verified?.gate.code, 'case_regression');

    const entry = readLedger(loadConfig(root)).find((e) => e.proposalId === 'p-manual-reject');
    assert.ok(entry !== undefined, '账本里必须有这条尝试');
    assert.equal(entry.outcome, 'not_realized', '门拒的尝试是教训，不是 dropped');
    assert.match(entry.gateReason ?? '', /用例变失败/);
  });
});
