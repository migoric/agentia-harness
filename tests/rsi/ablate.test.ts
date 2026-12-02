import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scriptedClient } from '@migor/agentia';
import { discoverAssets } from '../../src/assets/discover.ts';
import type { AssetSet, SkillAsset } from '../../src/assets/types.ts';
import { loadConfig } from '../../src/config/index.ts';
import type { GateResult } from '../../src/evals/gate/gate.ts';
import type { CaseResult, EvalReport } from '../../src/evals/types.ts';
import { revertLast } from '../../src/rsi/accept/accept.ts';
import { runCycle } from '../../src/rsi/loop.ts';
import type { Proposer } from '../../src/rsi/propose/propose.ts';
import { readJournal } from '../../src/rsi/record/journal.ts';
import type { VerifyOutcome } from '../../src/rsi/types.ts';
import {
  ablateProposals,
  ablateQueue,
  ablateVerdict,
  DEFAULT_ABLATE_GAIN,
  isAblatePatch,
} from '../../src/rsi/verify/ablate.ts';
import { applyPatch } from '../../src/rsi/verify/verify.ts';

/**
 * 消融（ablation）——「整份退役会不会更好」的对照实验。
 *
 * 被守住的几件事：
 * - 提案是机械的：只提「基线里被调用过、且未退役」的技能；不花一次模型调用；
 * - 排队按调用次数降序、每轮有上限、超上限的写明「下次再试」；
 * - 采纳判据：门放行之外，成本（或 token 代理）必须降够 minGain —— 「没变差」不算收益；
 * - 退役是 frontmatter 一行（`retired: true`），回滚就是删掉它；
 * - 补丁守序：消融不改正文、不改 settings、只对 skill、不重复退役。
 */

function skill(over: Partial<SkillAsset> = {}): SkillAsset {
  return {
    kind: 'skill',
    name: 's',
    version: '1',
    description: 'd',
    body: '正文',
    fingerprint: 'f',
    path: '/x/s.md',
    model: undefined,
    tools: [],
    toolsDeclared: false,
    businessTools: [],
    businessToolsDeclared: false,
    maxIterations: undefined,
    policyFields: {},
    retired: false,
    referencesOnDemand: false,
    ...over,
  };
}

function res(name: string, skills: readonly string[]): CaseResult {
  return {
    name,
    task: name,
    passed: true,
    failures: [],
    tokens: 100,
    costUsd: 0.01,
    iterations: 1,
    durationMs: 1,
    stopReason: 'end_turn',
    excerpt: '',
    skills,
    subagents: [],
  };
}

function report(cases: readonly CaseResult[]): EvalReport {
  return {
    total: cases.length,
    passed: cases.filter((c) => c.passed).length,
    passRate: 1,
    tokens: cases.reduce((s, c) => s + c.tokens, 0),
    costUsd: 0.01 * cases.length,
    costKnown: true,
    cases,
    assetFingerprint: 'fp',
    agent: 'main@1',
    skillHits: [],
  };
}

function set(skills: readonly SkillAsset[]): AssetSet {
  return { skills, agents: [], fingerprint: 'fp' };
}

describe('ablateProposals：只提「被调用过且未退役」的技能', () => {
  const assets = set([
    skill({ name: 'used' }),
    skill({ name: 'idle' }),
    skill({ name: 'old', retired: true }),
  ]);
  const baseline = report([res('a', ['used']), res('b', ['used', 'old'])]);

  it('没用过的与已退役的都不提案', () => {
    const proposals = ablateProposals(baseline, assets, 1);
    assert.deepEqual(
      proposals.map((p) => p.patch.target),
      ['skill:used'],
    );
  });

  it('补丁形状：ablate=true、after===before（退役不改正文）、kind=ablate', () => {
    const [p] = ablateProposals(baseline, assets, 1);
    assert.ok(p !== undefined);
    assert.equal(p.kind, 'ablate');
    assert.ok(isAblatePatch(p.patch));
    assert.equal(p.patch.after, p.patch.before);
    assert.ok(p.rationale.includes('2 条用例'), '理由里要写出它被多少用例用过');
  });

  it('带了 manifestFacts 时清单必须有 unverified（「这次绿灯证明不了什么」）', () => {
    const [p] = ablateProposals(baseline, assets, 1, {
      holdout: false,
      repeat: 1,
      costKnown: false,
    });
    assert.ok(p?.manifest !== undefined);
    assert.ok(p.manifest.unverified !== undefined);
    assert.ok(p.manifest.unverified.some((u) => u.includes('留出集')));
    assert.ok(p.manifest.unverified.some((u) => u.includes('单次采样')));
    assert.ok(p.manifest.unverified.some((u) => u.includes('成本未定价')));
  });

  it('不给 facts 就不写 unverified（不知道就不猜）', () => {
    const [p] = ablateProposals(baseline, assets, 1);
    assert.equal(p?.manifest?.unverified, undefined);
  });
});

describe('ablateQueue：排序、上限与目标过滤', () => {
  const assets = set([skill({ name: 'hot' }), skill({ name: 'warm' }), skill({ name: 'cold' })]);
  const baseline = report([
    res('a', ['hot']),
    res('b', ['hot', 'warm']),
    res('c', ['hot']),
    res('d', ['warm']),
    res('e', ['cold']),
  ]);
  const facts = { holdout: true, repeat: 3, costKnown: true };

  it('按调用次数降序，maxAblate 截断，超出的写明「下次再试」', () => {
    const q = ablateQueue(baseline, assets, { maxAblate: 2, facts });
    assert.deepEqual(
      q.verify.map((p) => p.patch.target),
      ['skill:hot', 'skill:warm'],
      '被更多用例用到的先验（它最贵）',
    );
    assert.equal(q.skipped, 1);
    assert.equal(q.rejected.length, 1);
    assert.match(q.rejected[0]?.reason ?? '', /超过本轮消融上限（2）/);
    assert.equal(q.rejected[0]?.proposal.patch.target, 'skill:cold');
  });

  it('allowedTargets 拒绝的目标不进验证队列（远程：没有文件映射的目标）', () => {
    const q = ablateQueue(baseline, assets, {
      maxAblate: 3,
      facts,
      allowedTargets: (t) => t !== 'skill:hot',
    });
    assert.deepEqual(
      q.verify.map((p) => p.patch.target),
      ['skill:warm', 'skill:cold'],
    );
    assert.ok(q.rejected.some((r) => r.proposal.patch.target === 'skill:hot'));
  });
});

describe('ablateVerdict：降幅不够就是「留着没有坏处」', () => {
  const base = {
    ok: true,
    code: 'pass',
    reason: '无变化',
    regressedCases: [],
    fixedCases: [],
    passRateDelta: 0,
    sameAssets: false,
    sameCaseSet: true,
    onlyInBaseline: [],
    onlyInCandidate: [],
    sameModel: true,
    sameAgent: true,
  } as const;
  const outcome = (gate: GateResult): VerifyOutcome => ({
    proposal: {
      id: 'p-1',
      modeId: 'ablate:skill:s',
      kind: 'ablate',
      rationale: 'r',
      layer: 'L1',
      patch: { target: 'skill:s', before: 'b', after: 'b', ablate: true },
    },
    baseline: report([]),
    candidate: report([]),
    gate,
  });

  it('成本降够 minGain ⇒ 采纳', () => {
    const v = ablateVerdict(
      outcome({ ...base, tokenDelta: -0.2, costDelta: -0.3, costBasis: 'cost' }),
    );
    assert.equal(v.ok, true);
    assert.match(v.reason, /成本降了 30\.0%/);
  });

  it('只降了一点 ⇒ 拒，理由说清差多少', () => {
    const v = ablateVerdict(
      outcome({ ...base, tokenDelta: -0.2, costDelta: -0.05, costBasis: 'cost' }),
    );
    assert.equal(v.ok, false);
    assert.match(v.reason, /只变化 -5\.0%（需至少降 10%）/);
  });

  it('成本没读数时退回 token 代理（与门同一条判据）', () => {
    const v = ablateVerdict(
      outcome({ ...base, tokenDelta: -0.4, costDelta: undefined, costBasis: 'tokens' }),
    );
    assert.equal(v.ok, true);
    assert.match(v.reason, /token降了 40\.0%/);
  });

  it('两边都没读数 ⇒ 不采纳（省了多少都不知道，就不能说「更便宜」）', () => {
    const v = ablateVerdict(
      outcome({ ...base, tokenDelta: Number.NaN, costDelta: undefined, costBasis: 'tokens' }),
    );
    // tokenDelta 是 NaN 时判定不可依赖 —— 这条路不该发生（门会给数），但给了就必须拒
    assert.equal(v.ok, false);
  });

  it('可自定义 minGain', () => {
    const o = outcome({ ...base, tokenDelta: -0.05, costDelta: -0.05, costBasis: 'cost' });
    assert.equal(ablateVerdict(o, 0.01).ok, true);
    assert.equal(ablateVerdict(o, DEFAULT_ABLATE_GAIN).ok, false);
  });
});

describe('applyPatch：消融补丁的边界', () => {
  const assets = set([skill({ name: 's', body: '原正文' })]);

  it('退役写进内存资产：retired = true，正文不动（renderFile 要读原文件，用真工程）', () => {
    const root = mkdtempSync(join(tmpdir(), 'harness-ablate-patch-'));
    mkdirSync(join(root, 'skills'), { recursive: true });
    writeFileSync(
      join(root, 'skills', 's.md'),
      '---\nname: s\nversion: 1\ndescription: d\n---\n原正文\n',
      'utf8',
    );
    const real = discoverAssets({ skills: join(root, 'skills'), agents: join(root, 'agents') });
    const next = applyPatch(real, {
      target: 'skill:s',
      before: '原正文',
      after: '原正文',
      ablate: true,
    });
    assert.equal(next.skills[0]?.retired, true);
    assert.equal(next.skills[0]?.body, '原正文');
  });

  it('只对 skill 合法（agent 不能退役）', () => {
    const withAgent: AssetSet = {
      skills: [],
      agents: [
        {
          kind: 'agent',
          name: 'a',
          version: '1',
          description: 'd',
          body: '正文',
          fingerprint: 'f',
          path: '/x/a.md',
          model: undefined,
          tools: [],
          toolsDeclared: false,
          businessTools: [],
          businessToolsDeclared: false,
          maxIterations: undefined,
          maxCostUsd: undefined,
          subagents: [],
          policyFields: {},
          retired: false,
          referencesOnDemand: false,
        },
      ],
      fingerprint: 'fp',
    };
    assert.throws(
      () =>
        applyPatch(withAgent, { target: 'agent:a', before: '正文', after: '正文', ablate: true }),
      /消融只对 skill 合法/,
    );
  });

  it('已退役 / 改正文 / 带 settings 一律拒', () => {
    const retired = set([skill({ name: 's', retired: true })]);
    assert.throws(
      () => applyPatch(retired, { target: 'skill:s', before: '正文', after: '正文', ablate: true }),
      /已经退役/,
    );
    assert.throws(
      () =>
        applyPatch(assets, { target: 'skill:s', before: '原正文', after: '改了', ablate: true }),
      /消融不改正文/,
    );
    assert.throws(
      () =>
        applyPatch(assets, {
          target: 'skill:s',
          before: '原正文',
          after: '原正文',
          ablate: true,
          settings: { maxIterations: '3' },
        }),
      /不改策略字段/,
    );
  });
});

describe('消融与 runCycle 的接线（scriptedClient 全链路）', () => {
  const USAGE = {
    input_tokens: 10,
    output_tokens: 5,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  const endTurn = (text: string) => ({
    id: 'm',
    model: 'claude-opus-5',
    stop_reason: 'end_turn',
    usage: USAGE,
    content: [{ type: 'text', text }],
  });
  const toolUse = (name: string, input: unknown) => ({
    id: 'm',
    model: 'claude-opus-5',
    stop_reason: 'tool_use',
    usage: USAGE,
    content: [{ type: 'tool_use', id: `tu_${name}`, name, input }],
  });

  function project(): { root: string; skillPath: string } {
    const root = mkdtempSync(join(tmpdir(), 'harness-ablate-'));
    const w = (rel: string, text: string): void => {
      const p = join(root, rel);
      mkdirSync(join(p, '..'), { recursive: true });
      writeFileSync(p, text, 'utf8');
    };
    w('agents/main.md', '---\nname: main\nversion: 1\ndescription: 主 agent\n---\n你是执行者。\n');
    w(
      'skills/helper.md',
      '---\nname: helper\nversion: 1\ndescription: 帮助细则\n---\n细则全文：照章办事。\n',
    );
    w('evals/use-it.md', '---\nname: use-it\nexpect_contains: 结论\n---\n任务：给出结论\n');
    return { root, skillPath: join(root, 'skills', 'helper.md') };
  }

  // 基线：helper 在工具表里 ⇒ 调它（3 次模型调用）；候选（已退役）：不在 ⇒ 直接答（1 次）。
  // token 降 2/3，远超 minGain —— 「没变差、更便宜」应当被采纳。
  const step = (params: unknown) => {
    const p = params as {
      system?: string | Array<{ text?: string }>;
      messages?: unknown;
      tools?: readonly { name: string }[];
    };
    const system =
      typeof p.system === 'string'
        ? p.system
        : (p.system ?? []).map((b) => b.text ?? '').join('\n');
    if (system.includes('细则全文')) return endTurn('细则：照章办事');
    const message = JSON.stringify(p.messages ?? []);
    if (message.includes('tu_helper') || message.includes('细则：照章办事'))
      return endTurn('结论：照章办结');
    if ((p.tools ?? []).some((t) => t.name === 'helper'))
      return toolUse('helper', { task: '查细则' });
    return endTurn('结论：直接办结');
  };

  it('退役更便宜且无回归 ⇒ 采纳、写入 retired: true、journal 记 ablated；回滚即删行', async () => {
    const { root, skillPath } = project();
    const config = loadConfig(root);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    const proposer: Proposer = {
      // 零失败模式时编排层根本不该调提案器（没有可修的东西，那次调用买不到任何提案）
      propose: async () => {
        throw new Error('没有失败模式时不该调提案器');
      },
    };

    const report = await runCycle({
      config,
      assets,
      client: scriptedClient(Array.from({ length: 20 }, () => step)),
      proposer,
      ablate: true,
    });

    assert.deepEqual(report.ablate, { proposed: 1, skipped: 0, minGain: DEFAULT_ABLATE_GAIN });
    assert.equal(report.accepted.length, 1);
    assert.equal(report.accepted[0]?.kind, 'ablate');
    assert.match(readFileSync(skillPath, 'utf8'), /retired: true/, '退役必须落进 frontmatter');
    const journal = readJournal(config);
    assert.equal(journal.at(-1)?.ablated, true, 'journal 必须标出这是一条消融采纳（回滚据此删行）');

    const restored = revertLast(config);
    assert.ok(restored.entry.reverted === true);
    assert.doesNotMatch(readFileSync(skillPath, 'utf8'), /retired/, '回滚后这一行必须消失');
  });

  it('不开 --ablate 时报告里没有 ablate 字段（「没试」与「试了没用」必须分得开）', async () => {
    const { root } = project();
    const config = loadConfig(root);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    const report = await runCycle({
      config,
      assets,
      client: scriptedClient(Array.from({ length: 20 }, () => step)),
      proposer: { propose: async () => ({ proposals: [], cost: { usd: 0, known: true } }) },
    });
    assert.equal(report.ablate, undefined);
    assert.equal(report.accepted.length, 0);
  });
});
