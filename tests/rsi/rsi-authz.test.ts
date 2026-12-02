/**
 * 授权边界的两个入口：`rsi.protect`（不许改）与 `--require-approval`（要人批）。
 *
 * 这两条都不是「功能」，是**产品属性**：客户要能说「这份资产不会被自动改」，
 * 运维要能说「结构变更要人点头」。所以测的不是「筛掉了」，而是三件后果：
 * 资产一个字节没动、理由进了轮次记录（不是「少了一条提案」）、待批项能被找回。
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { Trace } from '@migor/agentia';
import { discoverAssets } from '../../src/assets/discover.ts';
import { loadConfig } from '../../src/config/index.ts';
import { listApprovals } from '../../src/rsi/accept/approval.ts';
import { runCycle } from '../../src/rsi/loop.ts';
import type { Proposer } from '../../src/rsi/propose/propose.ts';
import type { Proposal } from '../../src/rsi/types.ts';
import type { CaseRunner } from '../../src/run/case-runner.ts';
import type { RunOutcome } from '../../src/run/runner.ts';

const TRACE = {
  traceId: 't-1',
  startedAt: 0,
  endedAt: 1,
  spans: [],
  totalUsage: { inputTokens: 3, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0 },
} as unknown as Trace;

const BODY = '你是执行者。给出判定。';

function project(extra: Record<string, unknown> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-authz-'));
  const w = (rel: string, text: string): void => {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text, 'utf8');
  };
  w('agents/main.md', `---\nname: main\nversion: 1\ndescription: 主 agent\n---\n${BODY}\n`);
  w('evals/e1.md', '---\nname: e1\nexpect_contains: 结论\n---\n判断这段文字是否合格\n');
  if (Object.keys(extra).length > 0) {
    writeFileSync(join(root, 'harness.config.json'), JSON.stringify(extra), 'utf8');
  }
  return root;
}

/** 基线不合格、候选合格：第一次「还不合格」，之后都「结论：合格」 */
function stagedRunner(failFirst = 1): CaseRunner {
  let i = 0;
  return {
    model: 'stub',
    agent: { name: 'main', version: '1' },
    async run(): Promise<RunOutcome> {
      // 前 `failFirst` 次不合格（基线），之后合格（候选）
      const text = i < failFirst ? '还不合格' : '结论：合格';
      i += 1;
      return {
        text,
        ok: true,
        stopReason: 'end_turn',
        iterations: 1,
        trace: TRACE,
        tokens: 5,
        costUsd: undefined,
        costNote: 'unreported',
        durationMs: 1,
        skills: [],
        subagents: [],
        agent: 'main',
      } as unknown as RunOutcome;
    },
  } as unknown as CaseRunner;
}

function proposerReturning(proposal: Proposal): Proposer {
  return {
    async propose() {
      return { proposals: [proposal], cost: { usd: 0, known: true } };
    },
  };
}

/** `before` 必须与磁盘上的正文**逐字**一致（含结尾换行），所以从资产里取，不手抄 */
const agentProposal = (before: string, over: Partial<Proposal['patch']> = {}): Proposal => ({
  id: 'p-1796000000000-0',
  modeId: 'm-1',
  kind: 'omission',
  rationale: '缺一步',
  patch: {
    target: 'agent:main',
    before,
    after: `${before.trimEnd()}\n\n先看日志。\n`,
    ...over,
  },
  layer: 'L1',
});

describe('rsi.protect —— 人维护的资产不被自动改', () => {
  it('命中保护：提案在验证前被拒，理由进记录，资产一字节未动', async () => {
    const root = project({ model: 'claude-opus-5', rsi: { protect: ['agent:main'] } });
    const config = loadConfig(root);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    const file = join(root, 'agents', 'main.md');
    const before = readFileSync(file, 'utf8');
    const body = assets.agents[0]?.body;
    assert.ok(body !== undefined);

    let proposed = false;
    const prop = proposerReturning(agentProposal(body));
    const report = await runCycle({
      config,
      assets,
      runner: stagedRunner(),
      // 提案器被调到了（模型的钱已经花了），但验证之前就被拦下
      proposer: {
        async propose(ctx) {
          proposed = true;
          return prop.propose(ctx);
        },
      },
    });

    assert.equal(proposed, true);
    assert.equal(report.accepted.length, 0);
    assert.equal(report.verified.length, 0, '被保护的目标不该花验证的钱');
    const why = report.rejected.map((r) => r.reason).join('\n');
    assert.match(why, /rsi\.protect/);
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal(existsSync(join(root, '.workspace', 'rsi', 'journal.jsonl')), false);
  });

  it('没命中保护：同一条提案照常走到验证并采纳', async () => {
    const root = project({ model: 'claude-opus-5', rsi: { protect: ['skill:other'] } });
    const config = loadConfig(root);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });

    const report = await runCycle({
      config,
      assets,
      runner: stagedRunner(),
      proposer: proposerReturning(agentProposal(assets.agents[0]?.body ?? '')),
    });
    assert.equal(report.accepted.length, 1);
    assert.equal(report.rejected.length, 0);
  });
});

describe('--require-approval —— 结构改动要人批', () => {
  it('L3 补丁（换模型）+ 阈值 l1 ⇒ 不落盘，写一条 level=3 的待批', async () => {
    const root = project({ model: 'claude-opus-5' });
    const config = loadConfig(root);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    const file = join(root, 'agents', 'main.md');
    const before = readFileSync(file, 'utf8');
    const body = assets.agents[0]?.body;
    assert.ok(body !== undefined);

    const report = await runCycle({
      config,
      assets,
      runner: stagedRunner(3),
      repeat: 3,
      requireApprovalLevel: 1,
      proposer: proposerReturning(agentProposal(body, { settings: { model: 'claude-haiku-4-5' } })),
    });

    // 过了门，但没有落盘：这两件事必须同时成立，否则「待批」是假的
    assert.equal(report.pending?.length, 1);
    assert.equal(report.accepted.length, 0);
    assert.equal(report.verified.length, 1, '待批的前提是「验过且通过」');
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal(existsSync(join(root, '.workspace', 'rsi', 'journal.jsonl')), false);

    const pending = listApprovals(config).records;
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.level, 3, '级别要按补丁里最高的那个旋钮算，不是按阈值');
    assert.notEqual(pending[0]?.reason, '', '待批记录里要能读到当初的门结论');
    // 记录里带的是「要改哪个文件」，而不是等到应用时再推导
    assert.equal(pending[0]?.file, file);
  });

  it('只改正文（L0）且阈值缺省 l3 ⇒ 直接落盘（日常改动默认不拦）', async () => {
    const root = project({ model: 'claude-opus-5' });
    const config = loadConfig(root);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });

    const report = await runCycle({
      config,
      assets,
      runner: stagedRunner(),
      proposer: proposerReturning(agentProposal(assets.agents[0]?.body ?? '')),
    });
    assert.equal(report.pending, undefined);
    assert.equal(report.accepted.length, 1);
  });
});
