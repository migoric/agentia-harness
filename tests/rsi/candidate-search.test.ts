import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scriptedClient } from '@migor/agentia';
import { discoverAssets } from '../../src/assets/discover.ts';
import { loadConfig } from '../../src/config/index.ts';
import type { GateResult } from '../../src/evals/gate/gate.ts';
import type { EvalReport } from '../../src/evals/types.ts';
import { Spender } from '../../src/rsi/budget/spender.ts';
import { expandSearchPool, runCandidateSearch } from '../../src/rsi/cycle/candidate-search.ts';
import {
  diffHunks,
  mergeBodies,
  mergeProposals,
  splitLines,
} from '../../src/rsi/cycle/merge-proposal.ts';
import { dominates, paretoRows, pickFromFront, searchPointOf } from '../../src/rsi/cycle/pareto.ts';
import type { Rejection } from '../../src/rsi/cycle/plan-gates.ts';
import { runCycle } from '../../src/rsi/loop.ts';
import type { CycleOptions } from '../../src/rsi/options.ts';
import type { FailureMode, Proposal, VerifyOutcome } from '../../src/rsi/types.ts';

/**
 * 候选搜索（`--search <n>`）：多候选反思扩池 → 全验 → 同目标互补合并 → Pareto 选赢家。
 *
 * 三条独立的判据，各自有独立的退化方式：
 * - **Pareto**：算错方向会让「更贵更差」的候选赢，读报告的人却看不出（front 是一份读数）；
 * - **合并**：保守边界松一格（重叠也合并 / 跨目标也合并）就会产出谁也没验证过的正文；
 * - **端到端**：开了搜索却还是 first-acceptable（或没开搜索却变了老行为）都看不出来。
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

function tempProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-search-'));
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text, 'utf8');
  }
  return root;
}

function settingsProject(): string {
  return tempProject({
    'agents/main.md':
      '---\nname: main\nversion: 1\ndescription: 主 agent\n---\n第一行\n第二行\n第三行\n',
    'skills/s/SKILL.md': '---\nname: s\ndescription: 口径\n---\n你查口径。\n',
  });
}

function proposalOn(
  target: string,
  after: string,
  id = 'p1',
  before = '第一行\n第二行\n第三行',
): Proposal {
  return {
    id,
    modeId: 'm',
    kind: 'wrong_answer',
    rationale: 'r',
    layer: 'L1',
    patch: { target, before, after },
  };
}

function outcomeOf(
  proposal: Proposal,
  passRate: number,
  costUsd: number,
  tokens = 100,
): VerifyOutcome {
  return {
    proposal,
    baseline: { passRate: 0, tokens: 0, costUsd: 0, costKnown: true } as EvalReport,
    candidate: { passRate, costUsd, costKnown: true, tokens } as EvalReport,
    gate: { ok: true } as GateResult,
  } as VerifyOutcome;
}

async function searchCtx(root: string, limitUsd?: number) {
  const config = loadConfig(root);
  const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
  const spending = await Spender.open(config, {
    meter: null,
    ...(limitUsd !== undefined ? { limitUsd } : {}),
  });
  const opts: CycleOptions = {
    config,
    assets,
    proposer: { propose: async () => ({ proposals: [], cost: { usd: 0, known: true } }) },
  };
  return { config, assets, spending, opts };
}

describe('候选搜索 · Pareto 前沿', () => {
  it('成本口径：已知美元用美元（小数 6 位），未知退回 token', () => {
    const usd = searchPointOf({
      proposalId: 'a',
      passRate: 1,
      costUsd: 0.0123456,
      costKnown: true,
      tokens: 999,
    });
    assert.deepEqual(usd, { proposalId: 'a', passRate: 1, cost: 0.012346, costUnit: 'usd' });
    const tok = searchPointOf({
      proposalId: 'b',
      passRate: 1,
      costUsd: 0.02,
      costKnown: false,
      tokens: 999,
    });
    assert.deepEqual(tok, { proposalId: 'b', passRate: 1, cost: 999, costUnit: 'token' });
    const noCost = searchPointOf({ proposalId: 'c', passRate: 1, tokens: 7 });
    assert.equal(noCost.costUnit, 'token');
    assert.equal(noCost.cost, 7);
  });

  it('高通过率与低成本各占一极时互不支配，都在前沿上', () => {
    const rows = paretoRows([
      { proposalId: 'a', passRate: 1, costUsd: 0.02, costKnown: true, tokens: 100 },
      { proposalId: 'b', passRate: 0.5, costUsd: 0.01, costKnown: true, tokens: 50 },
    ]);
    assert.deepEqual(
      rows.map((r) => [r.proposalId, r.onFront]),
      [
        ['a', true],
        ['b', true],
      ],
    );
    assert.equal(rows[0]?.dominatedBy, undefined);
    assert.equal(rows[1]?.dominatedBy, undefined);
  });

  it('同通过率时更便宜者支配更贵者；不同成本单位互不支配', () => {
    const same = paretoRows([
      { proposalId: 'exp', passRate: 0.5, costUsd: 0.02, costKnown: true, tokens: 100 },
      { proposalId: 'cheap', passRate: 0.5, costUsd: 0.01, costKnown: true, tokens: 100 },
    ]);
    assert.equal(same[0]?.onFront, false);
    assert.equal(same[0]?.dominatedBy, 'cheap');
    assert.equal(same[1]?.onFront, true);

    const mixed = paretoRows([
      { proposalId: 'usd', passRate: 0.5, costUsd: 0.01, costKnown: true, tokens: 100 },
      { proposalId: 'tok', passRate: 0.5, costUsd: 0.05, costKnown: false, tokens: 5 },
    ]);
    assert.ok(
      mixed.every((r) => r.onFront),
      '美元与 token 不可比，不能给任何一方记被支配',
    );
  });

  it('dominates 要求至少一项严格更好；完全相同不算支配', () => {
    const a = { proposalId: 'a', passRate: 0.5, cost: 0.01, costUnit: 'usd' as const };
    const b = { proposalId: 'b', passRate: 0.5, cost: 0.01, costUnit: 'usd' as const };
    assert.equal(dominates(a, b), false);
    assert.equal(dominates({ ...a, passRate: 0.6 }, b), true);
    assert.equal(dominates({ ...a, cost: 0.005 }, b), true);
    assert.equal(dominates({ ...a, passRate: 0.4 }, b), false);
  });

  it('pickFromFront：通过率最高优先 → 同率成本低 → 平局按输入顺序', () => {
    const rows = paretoRows([
      { proposalId: 'cheap', passRate: 0.5, costUsd: 0.01, costKnown: true, tokens: 10 },
      { proposalId: 'best', passRate: 1, costUsd: 0.05, costKnown: true, tokens: 10 },
      { proposalId: 'twin', passRate: 1, costUsd: 0.05, costKnown: true, tokens: 10 },
    ]);
    // best 与 twin 同分同价：两者都不是被支配；顺序取先出现的 best
    assert.equal(pickFromFront(rows), 'best');
    const cheaperBest = paretoRows([
      { proposalId: 'pricey', passRate: 1, costUsd: 0.09, costKnown: true, tokens: 10 },
      { proposalId: 'lean', passRate: 1, costUsd: 0.02, costKnown: true, tokens: 10 },
    ]);
    assert.equal(pickFromFront(cheaperBest), 'lean', '通过率一样时不该只看顺序');
    assert.equal(pickFromFront([]), undefined);
  });
});

describe('候选合并 · 保守三路合并', () => {
  const base = 'A\nB\nC\nD\n';

  it('改动行不重叠 ⇒ 合并后两处都在', () => {
    const merged = mergeBodies(base, 'A2\nB\nC\nD\n', 'A\nB\nC\nD2\n');
    assert.deepEqual(merged, { ok: true, body: 'A2\nB\nC\nD2\n' });
  });

  it('同点插入与重叠区间都拒绝，理由写明冲突行', () => {
    const samePoint = mergeBodies(base, 'X\nA\nB\nC\nD\n', 'Y\nA\nB\nC\nD\n');
    assert.equal(samePoint.ok, false);
    if (!samePoint.ok) assert.match(samePoint.reason, /插入/);

    const overlap = mergeBodies('A\nB\nC\nD\n', 'A\nB1\nC\nD\n', 'A\nB2\nC\nD\n');
    assert.equal(overlap.ok, false);
    if (!overlap.ok) assert.match(overlap.reason, /第 2–2 行|第 2 行/);
  });

  it('splitLines 保留尾随换行产生的空行；超大正文放弃合并', () => {
    assert.deepEqual(splitLines('A\nB\n'), ['A', 'B', '']);
    const big = Array.from({ length: 2100 }, (_, i) => `line-${i}\n`).join('');
    const tooBig = mergeBodies(big, `${big}x`, `${big}y`);
    assert.equal(tooBig.ok, false);
    if (!tooBig.ok) assert.match(tooBig.reason, /太大/);
  });

  it('mergeProposals：拒绝不同目标 / 基线不同 / 消融；接受时产出普通 L1 提案', () => {
    const a = proposalOn('agent:main', 'A2\nB\nC\nD\n', 'a', base);
    const b = proposalOn('agent:main', 'A\nB\nC\nD2\n', 'b', base);
    const otherTarget = proposalOn('skill:s', 'A\nB\nC\nD2\n', 'b', base);
    const diff = mergeProposals(a, otherTarget);
    assert.equal(diff.ok, false);
    if (!diff.ok) assert.match(diff.reason, /目标不同/);

    const otherBase = proposalOn('agent:main', 'A\nB\nC\nD2\n', 'b', 'A\nB\nC\nD2\n');
    const stale = mergeProposals(a, otherBase);
    assert.equal(stale.ok, false);
    if (!stale.ok) assert.match(stale.reason, /基线正文不同/);

    const ablate = { ...a, id: 'ab', patch: { ...a.patch, ablate: true as const } };
    const abl = mergeProposals(ablate, b);
    assert.equal(abl.ok, false);
    if (!abl.ok) assert.match(abl.reason, /消融/);

    const ok = mergeProposals(
      { ...a, patch: { ...a.patch, settings: { model: 'x' } }, expectMenuChange: true },
      { ...b, patch: { ...b.patch, settings: { theme: 'y' } } },
    );
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.proposal.id, 'a-m');
      assert.equal(ok.proposal.modeId, 'merge');
      assert.equal(ok.proposal.layer, 'L1');
      assert.equal(ok.proposal.expectMenuChange, true);
      assert.deepEqual(ok.proposal.patch.settings, { model: 'x', theme: 'y' });
      assert.equal(ok.proposal.patch.after, 'A2\nB\nC\nD2\n');
    }
  });

  it('frontmatter 同键不同值拒绝；合并后正文为空拒绝', () => {
    const a = proposalOn('agent:main', 'A2\nB\nC\nD\n', 'a', base);
    const b = proposalOn('agent:main', 'A\nB\nC\nD2\n', 'b', base);
    const conflict = mergeProposals(
      { ...a, patch: { ...a.patch, settings: { model: 'x' } } },
      { ...b, patch: { ...b.patch, settings: { model: 'y' } } },
    );
    assert.equal(conflict.ok, false);
    if (!conflict.ok) assert.match(conflict.reason, /字段 model 写了不同的值/);

    const empty = mergeProposals(
      proposalOn('agent:main', 'A', 'a', 'A\nB'),
      proposalOn('agent:main', 'B', 'b', 'A\nB'),
    );
    assert.equal(empty.ok, false);
    if (!empty.ok) assert.match(empty.reason, /正文是空的/);
  });

  it('diffHunks 对相同文本返回空块', () => {
    assert.deepEqual(diffHunks(splitLines('A\nB\n'), splitLines('A\nB\n')), []);
  });
});

describe('候选搜索 · 扩池（expandSearchPool）', () => {
  function modeOf(): FailureMode {
    return {
      id: 'm',
      kind: 'wrong_answer',
      signature: 's',
      count: 1,
      cases: ['e1'],
      samples: [],
      targets: [{ target: 'skill:s', cases: ['e1'] }],
    };
  }

  it('避开已提目标逐条再要，达到 limit 停；每条花费记账', async () => {
    const root = settingsProject();
    const { spending, opts } = await searchCtx(root);
    const proposals = [proposalOn('skill:s', '你查口径。改', 'p0')];
    const avoidedSeen: (readonly string[] | undefined)[] = [];
    await expandSearchPool({
      opts: {
        ...opts,
        proposer: {
          propose: async (ctx) => {
            avoidedSeen.push(ctx.avoidTargets);
            return {
              proposals: [proposalOn('agent:main', '第一行\n第二行\n第三行\n补充', 'p1')],
              cost: { usd: 0.01, known: true },
            };
          },
        },
      },
      proposals,
      limit: 2,
      spending,
      modes: [modeOf()],
      lessons: [],
      successes: [],
      audience: {} as never,
      manifestFacts: { holdout: false, repeat: 1, costKnown: true },
    });
    assert.deepEqual(
      proposals.map((p) => p.patch.target),
      ['skill:s', 'agent:main'],
    );
    assert.deepEqual(avoidedSeen, [['skill:s']]);
    assert.equal(spending.spentUsd, 0.01);
  });

  it('没有未试目标就收手（连提案器都不调）；预算已超不开跑', async () => {
    const root = settingsProject();
    const { config, assets, spending, opts } = await searchCtx(root);
    let calls = 0;
    const proposer = {
      propose: async () => {
        calls += 1;
        return { proposals: [], cost: { usd: 0.01, known: true } };
      },
    };
    const proposals = [proposalOn('skill:s', 'x', 'p0'), proposalOn('agent:main', 'y', 'p1')];
    await expandSearchPool({
      opts: { ...opts, proposer },
      proposals,
      limit: 4,
      spending,
      modes: [modeOf()],
      lessons: [],
      successes: [],
      audience: {} as never,
      manifestFacts: { holdout: false, repeat: 1, costKnown: true },
    });
    assert.equal(calls, 0, '两个候选目标都试过了，备用目标决策应当直接返回 undefined');
    assert.equal(proposals.length, 2);

    const broke = await Spender.open(config, { meter: null, limitUsd: 0 });
    await broke.charge(0.01, true);
    const one = [proposalOn('skill:s', 'x', 'p0')];
    await expandSearchPool({
      opts: { ...opts, proposer },
      proposals: one,
      limit: 3,
      spending: broke,
      modes: [modeOf()],
      lessons: [],
      successes: [],
      audience: {} as never,
      manifestFacts: { holdout: false, repeat: 1, costKnown: true },
    });
    assert.equal(calls, 0, '预算用完不该再问提案器');
    assert.equal(one.length, 1);
    assert.equal(assets.agents.length, 1);
  });

  it('提案器没遵守排除表 ⇒ 花费照记、候选不入池、立即收手', async () => {
    const root = settingsProject();
    const { spending, opts } = await searchCtx(root);
    let calls = 0;
    const proposals = [proposalOn('skill:s', 'x', 'p0')];
    await expandSearchPool({
      opts: {
        ...opts,
        proposer: {
          propose: async () => {
            calls += 1;
            return {
              proposals: [proposalOn('skill:s', 'z', 'again')],
              cost: { usd: 0.02, known: true },
            };
          },
        },
      },
      proposals,
      limit: 3,
      spending,
      modes: [modeOf()],
      lessons: [],
      successes: [],
      audience: {} as never,
      manifestFacts: { holdout: false, repeat: 1, costKnown: true },
    });
    assert.equal(calls, 1);
    assert.equal(proposals.length, 1, '重复目标不入池，也不该空转再问');
    assert.equal(spending.spentUsd, 0.02, '模型调用真花了钱，必须记账');
  });
});

describe('候选搜索 · 选赢家（runCandidateSearch）', () => {
  it('≥2 条不同目标够格候选：不试合并，按 Pareto 选（高通过率优先，同率取便宜）', async () => {
    const root = settingsProject();
    const { opts, spending } = await searchCtx(root);
    const a = proposalOn('skill:s', 'a1', 'pA');
    const b = proposalOn('agent:main', 'b1', 'pB');
    const viable = [outcomeOf(a, 0.8, 0.02, 300), outcomeOf(b, 0.5, 0.01, 100)];
    const verified = [...viable];
    const rejected: Rejection[] = [];
    const r = await runCandidateSearch({
      opts,
      baseline: viable[0]?.baseline as EvalReport,
      trainCases: ['a'],
      spending,
      whyReject: () => undefined,
      viable,
      verified,
      rejected,
      limit: 2,
    });
    assert.equal(r.winner?.proposal.id, 'pA');
    assert.equal(r.budgetStopped, false);
    assert.deepEqual(r.facts, {
      limit: 2,
      verified: ['pA', 'pB'],
      viable: ['pA', 'pB'],
      front: ['pA', 'pB'],
      winner: 'pA',
    });
    assert.equal('merge' in r.facts, false, '没有同目标配对就不该落 merge 读数');
    assert.equal(rejected.length, 0);
  });

  it('同目标改动重叠 ⇒ merge.ok=false 带原因；赢家仍按 Pareto 选便宜的', async () => {
    const root = settingsProject();
    const { opts, spending } = await searchCtx(root);
    const p1 = proposalOn('agent:main', '第一行\n第二行甲\n第三行', 'p1');
    const p2 = proposalOn('agent:main', '第一行\n第二行乙\n第三行', 'p2');
    const viable = [outcomeOf(p1, 0.5, 0.01), outcomeOf(p2, 0.5, 0.02)];
    const verified = [...viable];
    const rejected: Rejection[] = [];
    const r = await runCandidateSearch({
      opts,
      baseline: viable[0]?.baseline as EvalReport,
      trainCases: ['a'],
      spending,
      whyReject: () => undefined,
      viable,
      verified,
      rejected,
      limit: 2,
    });
    assert.equal(r.winner?.proposal.id, 'p1');
    assert.equal(r.facts.front[0], 'p1');
    assert.equal(r.facts.front.length, 1, '同通过率更贵者被支配，不在前沿');
    assert.equal(r.facts.merge?.from.join(','), 'p1,p2');
    assert.equal(r.facts.merge?.ok, false);
    assert.match(r.facts.merge?.reason ?? '', /重叠/);
    assert.equal(r.facts.merge?.proposalId, undefined);
    assert.equal(verified.length, 2);
    assert.equal(rejected.length, 0);
  });

  it('合并成功但预算已用完 ⇒ 不验合并候选、记 budgetStopped 与 merge 读数', async () => {
    const root = settingsProject();
    const { opts, spending } = await searchCtx(root, 0);
    await spending.charge(0.01, true);
    const p1 = proposalOn('agent:main', '第一行甲\n第二行\n第三行', 'p1');
    const p2 = proposalOn('agent:main', '第一行\n第二行\n第三行乙', 'p2');
    const viable = [outcomeOf(p1, 0.5, 0.01), outcomeOf(p2, 0.5, 0.02)];
    const verified = [...viable];
    const rejected: Rejection[] = [];
    const r = await runCandidateSearch({
      opts,
      baseline: viable[0]?.baseline as EvalReport,
      trainCases: ['a'],
      spending,
      whyReject: () => undefined,
      viable,
      verified,
      rejected,
      limit: 2,
    });
    assert.equal(r.budgetStopped, true);
    assert.equal(r.facts.merge?.ok, false);
    assert.equal(r.facts.merge?.proposalId, 'p1-m');
    assert.match(r.facts.merge?.reason ?? '', /预算已用完/);
    assert.equal(verified.length, 2, '合并候选没被验证，不该进 verified');
    assert.equal(rejected.length, 0);
    assert.equal(r.winner?.proposal.id, 'p1');
  });

  it('零够格候选 / 单条够格候选：winner 如实缺席或唯一，且不试合并', async () => {
    const root = settingsProject();
    const { opts, spending } = await searchCtx(root);
    const empty = await runCandidateSearch({
      opts,
      baseline: { passRate: 0 } as EvalReport,
      trainCases: [],
      spending,
      whyReject: () => undefined,
      viable: [],
      verified: [],
      rejected: [],
      limit: 1,
    });
    assert.equal(empty.winner, undefined);
    assert.deepEqual(empty.facts, { limit: 1, verified: [], viable: [], front: [] });
    assert.equal('winner' in empty.facts, false);
    assert.equal('merge' in empty.facts, false);

    const only = outcomeOf(proposalOn('agent:main', 'x', 'p1'), 1, 0.01);
    const single = await runCandidateSearch({
      opts,
      baseline: only.baseline,
      trainCases: [],
      spending,
      whyReject: () => undefined,
      viable: [only],
      verified: [only],
      rejected: [],
      limit: 3,
    });
    assert.equal(single.winner?.proposal.id, 'p1');
    assert.equal(single.facts.winner, 'p1');
    assert.equal('merge' in single.facts, false);
  });
});

describe('候选搜索 · 端到端（runCycle）', () => {
  const BODY = '第一行\n第二行\n第三行';
  const AGENT = `---\nname: main\nversion: 1\ndescription: 主 agent\n---\n${BODY}\n`;

  function project(): string {
    return tempProject({
      'agents/main.md': AGENT,
      'evals/a.md': '---\nname: a\nexpect_contains: 甲好\n---\n任务甲\n',
      'evals/b.md': '---\nname: b\nexpect_contains: 乙好\n---\n任务乙\n',
    });
  }

  function proposals(): Proposal[] {
    return [
      proposalOn('agent:main', '第一行\n第二行甲改\n第三行', 'p1', BODY),
      proposalOn('agent:main', '第一行\n第二行\n第三行乙改', 'p2', BODY),
    ];
  }

  /** 模型回执：输出取决于 system 里有没有「甲改」「乙改」 */
  function step(params: unknown) {
    const p = params as { system?: string | Array<{ text?: string }>; messages?: unknown };
    const system =
      typeof p.system === 'string'
        ? p.system
        : (p.system ?? []).map((b) => b.text ?? '').join('\n');
    const message = JSON.stringify(p.messages ?? []);
    const hasJia = system.includes('甲改');
    const hasYi = system.includes('乙改');
    if (message.includes('任务甲')) return endTurn(hasJia ? '甲好' : '甲坏');
    if (message.includes('任务乙')) return endTurn(hasYi ? '乙好' : '乙坏');
    return endTurn('不相关');
  }

  async function cycle(search?: number) {
    const root = project();
    const config = loadConfig(root);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    return runCycle({
      config,
      assets,
      client: scriptedClient(Array.from({ length: 40 }, () => step)),
      proposer: {
        propose: async () => ({ proposals: proposals(), cost: { usd: 0, known: true } }),
      },
      ...(search !== undefined ? { search } : {}),
    });
  }

  it('--search 2：两条同目标互补候选都验 → 合并候选通过全部用例 → Pareto 选合并候选', async () => {
    const report = await cycle(2);
    const search = report.search;
    assert.ok(search !== undefined, '开了搜索必须落读数');
    assert.equal(search.limit, 2);
    assert.deepEqual(search.verified, ['p1', 'p2', 'p1-m']);
    assert.deepEqual(search.viable, ['p1', 'p2', 'p1-m']);
    assert.equal(search.winner, 'p1-m');
    assert.equal(search.merge?.ok, true);
    assert.deepEqual(search.merge?.from, ['p1', 'p2']);
    assert.equal(search.merge?.proposalId, 'p1-m');
    assert.equal(report.verified.length, 3, '合并候选的验证结果也要进 verified');
    assert.equal(report.accepted.length, 1, '仍然一轮只采纳一个');
    assert.equal(report.accepted[0]?.id, 'p1-m');
    assert.match(report.accepted[0]?.patch.after ?? '', /甲改/);
    assert.match(report.accepted[0]?.patch.after ?? '', /乙改/);
  });

  it('没开 --search ⇒ 老行为不变：不落 search 读数，第一条过门即赢家', async () => {
    const report = await cycle();
    assert.equal(report.search, undefined);
    assert.equal(report.verified.length, 1, 'first-acceptable 不该再验第二条');
    assert.equal(report.accepted[0]?.id, 'p1');
    assert.match(report.rejected.map((r) => r.reason).join(' | '), /已选定另一个提案/);
  });
});
