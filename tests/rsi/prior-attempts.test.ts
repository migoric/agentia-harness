import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scriptedClient } from '@migor/agentia';
import { discoverAssets } from '../../src/assets/discover.ts';
import { loadConfig } from '../../src/config/index.ts';
import { duplicateOf, patchKey, priorAttempts } from '../../src/rsi/cycle/prior-attempts.ts';
import { runCycle } from '../../src/rsi/loop.ts';
import { LlmProposer } from '../../src/rsi/propose/propose.ts';
import type { Proposal } from '../../src/rsi/types.ts';

/**
 * 「同一份资产上逐字相同的补丁不再验第二遍」。
 *
 * 这条规则的全部价值在**不花钱**：一轮只验一个提案，把那个额度花在已知答案上，
 * 这一轮就什么都没试。而它的全部风险也在省钱：判错了会永久跳过一个正当的重试。
 * 所以下面每条断言都对着一个「什么才叫同一份」的边界。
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

function patch(over: Partial<Proposal['patch']> = {}): Proposal['patch'] {
  return {
    target: 'agent:main',
    before: '你是执行者。',
    after: '你是执行者。结论：开头。',
    ...over,
  };
}

function proposal(over: Partial<Proposal['patch']> = {}, id = 'p1'): Proposal {
  return { id, modeId: 'm', kind: 'wrong_answer', layer: 'L1', rationale: '', patch: patch(over) };
}

function root(): string {
  return mkdtempSync(join(tmpdir(), 'harness-prior-'));
}

/** 手写一条轮次记录：读侧只校验结构，这里正好用它来构造「历史里的那一次」 */
function cycle(dir: string, id: string, verified: readonly Record<string, unknown>[]): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${id}.json`),
    `${JSON.stringify({ cycleId: id, at: '2026-12-01T00:00:00.000Z', dryRun: false, verified, accepted: [] })}\n`,
    'utf8',
  );
}

function outcome(
  p: Proposal['patch'],
  gate: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    proposal: {
      id: p.target,
      modeId: 'm',
      kind: 'wrong_answer',
      layer: 'L1',
      rationale: '',
      patch: p,
    },
    baseline: { assetFingerprint: 'FP', cases: [] },
    candidate: { assetFingerprint: 'FP2', cases: [] },
    gate,
    ...extra,
  };
}

describe('priorAttempts —— 哪些「验过」的结论可以搬用', () => {
  it('同指纹 + 逐字相同 ⇒ 命中，带轮次与那次的理由', () => {
    const config = loadConfig(root());
    cycle(join(config.workspaceDir, 'rsi', 'cycles'), 'c1', [
      outcome(patch(), { ok: false, code: 'pass_rate_dropped', reason: '通过率下降 33.3pt' }),
    ]);
    const prior = priorAttempts(config, 'FP');
    const hit = duplicateOf(prior, proposal());
    assert.ok(hit !== undefined);
    assert.equal(hit.cycleId, 'c1');
    assert.match(hit.reason, /通过率下降/);
  });

  it('资产指纹不同 ⇒ 不算（资产变过，同一段正文的含义就变了）', () => {
    const config = loadConfig(root());
    cycle(join(config.workspaceDir, 'rsi', 'cycles'), 'c1', [
      outcome(patch(), { ok: false, code: 'pass_rate_dropped', reason: '通过率下降' }),
    ]);
    // 现在的资产已经不是那一轮的那一份
    assert.equal(duplicateOf(priorAttempts(config, 'OTHER'), proposal()), undefined);
  });

  it('被预算截断的那次不算结论（`incomplete` = 没验完）', () => {
    const config = loadConfig(root());
    cycle(join(config.workspaceDir, 'rsi', 'cycles'), 'c1', [
      outcome(patch(), { ok: false, code: 'incomplete', reason: '少跑 2 条（预算耗尽）' }),
    ]);
    assert.equal(duplicateOf(priorAttempts(config, 'FP'), proposal()), undefined);
  });

  it('留出集的否决带上留出集的理由 —— 那是「换一个方向」最该读的一句', () => {
    const config = loadConfig(root());
    cycle(join(config.workspaceDir, 'rsi', 'cycles'), 'c1', [
      outcome(
        patch(),
        { ok: true, code: 'pass', reason: '修好 1 条' },
        {
          holdout: { gate: { ok: false, code: 'case_regression', reason: 'hold01 从通过变失败' } },
        },
      ),
    ]);
    const hit = duplicateOf(priorAttempts(config, 'FP'), proposal());
    assert.ok(hit !== undefined);
    assert.match(hit.reason, /留出集未通过.*hold01/);
  });

  it('改了一个字就不算同一份 —— 相似不是已知答案', () => {
    const config = loadConfig(root());
    cycle(join(config.workspaceDir, 'rsi', 'cycles'), 'c1', [
      outcome(patch({ after: '你是执行者。先给结论。' }), {
        ok: false,
        code: 'pass_rate_dropped',
        reason: 'x',
      }),
    ]);
    const prior = priorAttempts(config, 'FP');
    assert.equal(duplicateOf(prior, proposal()), undefined, '正文不同 ⇒ 结论不可搬');
    assert.ok(duplicateOf(prior, proposal({ after: '你是执行者。先给结论。' })) !== undefined);
  });

  it('只改 frontmatter 的提案按 settings 区分（正文一样但拧的旋钮不同）', () => {
    const config = loadConfig(root());
    cycle(join(config.workspaceDir, 'rsi', 'cycles'), 'c1', [
      outcome(patch({ settings: { model: 'a' } }), {
        ok: false,
        code: 'pass_rate_dropped',
        reason: 'x',
      }),
    ]);
    const prior = priorAttempts(config, 'FP');
    assert.equal(duplicateOf(prior, proposal({ settings: { model: 'b' } })), undefined);
    assert.ok(duplicateOf(prior, proposal({ settings: { model: 'a' } })) !== undefined);
  });

  it('patchKey 与 settings 的书写顺序无关（按 key 排序）', () => {
    assert.equal(
      patchKey(patch({ settings: { model: 'a', tools: 'x' } })),
      patchKey(patch({ settings: { tools: 'x', model: 'a' } })),
    );
  });
});

describe('一轮只验一个提案 —— 已知答案不该占用那个额度', () => {
  const AGENT_HEAD = '---\nname: main\nversion: 1\ndescription: 主 agent\n---\n';

  function project(): {
    config: ReturnType<typeof loadConfig>;
    assets: ReturnType<typeof discoverAssets>;
  } {
    const dir = root();
    const w = (rel: string, text: string): void => {
      const p = join(dir, rel);
      mkdirSync(join(p, '..'), { recursive: true });
      writeFileSync(p, text, 'utf8');
    };
    w('agents/main.md', `${AGENT_HEAD}你是执行者。\n`);
    w('evals/a.md', '---\nname: a\nexpect_contains: 结论\n---\n任务甲\n');
    const config = loadConfig(dir);
    return {
      config,
      assets: discoverAssets({ skills: config.skillsDir, agents: config.agentsDir }),
    };
  }

  /** 提案器恒定交出同一份「无效改动」：基线一直红，改动一直不解问题 ⇒ 两轮都不采纳 */
  const step = (params: unknown) => {
    const p = params as { system?: string | Array<{ text?: string }> };
    const system =
      typeof p.system === 'string'
        ? p.system
        : (p.system ?? []).map((b) => b.text ?? '').join('\n');
    if (system.includes('提示词工程师')) return endTurn('你是执行者。（无效改动）');
    return endTurn('不合格');
  };

  it('第二轮不会再验同一份补丁，而是直接判掉并说明理由', async () => {
    const { config, assets } = project();
    const first = await runCycle({
      config,
      assets,
      client: scriptedClient([step, step, step]),
      proposer: new LlmProposer(config),
    });
    assert.equal(first.verified.length, 1, '前置条件：第一轮真的验了（并且没过）');
    assert.equal(first.accepted.length, 0, '前置条件：资产没变 —— 第二轮才在同一份指纹上');

    const second = await runCycle({
      config,
      assets,
      // 只给基线 + 提案两次调用：候选若被派出去，这里的脚本就会用尽
      client: scriptedClient([step, step]),
      proposer: new LlmProposer(config),
    });
    assert.equal(second.verified.length, 0, '逐字相同的补丁不该再花一次验证');
    const dup = second.rejected.find((r) => r.reason.includes('逐字相同'));
    assert.ok(dup !== undefined, second.rejected.map((r) => r.reason).join(' | '));
    assert.match(dup.reason, /第 \d{4}-\d{2}-\d{2}T/);
  });
});
