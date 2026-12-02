import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../../src/config/index.ts';
import type { GateResult } from '../../src/evals/gate/gate.ts';
import type { EvalReport } from '../../src/evals/types.ts';
import { renderPrompt } from '../../src/rsi/propose/propose-prompt.ts';
import { renderSuccesses, successesOf } from '../../src/rsi/propose/successes.ts';
import { changeHunks } from '../../src/rsi/record/diff-hunks.ts';
import { revertNoteOf } from '../../src/rsi/record/revert-note.ts';
import type { FailureMode, Proposal } from '../../src/rsi/types.ts';

/**
 * 成功 diff 回灌（A3）。
 *
 * 这一块的失败方式都是「安静地帮倒忙」：把没落盘的改动当成成立过（提示词里出现一份
 * 资产从未有过的写法）、把整份正文贴进去（模型开始在旧稿上微调）、或不去重导致同一段
 * 改法占满篇幅。所以下面钉的是**取哪些、给多少、怎么措辞**，不是「跑得通」。
 */

function report(passed: string[]): EvalReport {
  return {
    total: 2,
    passed: passed.length,
    passRate: passed.length / 2,
    tokens: 20,
    costUsd: 0.01,
    costKnown: true,
    cases: passed.map((name) => ({
      name,
      task: 't',
      split: 'train' as const,
      passed: true,
      failures: [],
      tokens: 10,
      costUsd: 0.005,
      iterations: 1,
      durationMs: 1,
      stopReason: 'end_turn',
      excerpt: '',
      skills: [],
      subagents: [],
    })),
    assetFingerprint: 'fp',
    agent: 'main@1',
    skillHits: [],
  };
}

function gate(fixed: string[]): GateResult {
  return {
    ok: true,
    code: 'pass',
    reason: `修好 ${fixed.length} 条`,
    regressedCases: [],
    fixedCases: fixed,
    passRateDelta: 0.5,
    tokenDelta: 0,
    costDelta: undefined,
    costBasis: 'tokens',
    sameAssets: true,
    sameCaseSet: true,
    onlyInBaseline: [],
    onlyInCandidate: [],
    sameModel: undefined,
    sameAgent: true,
  };
}

function proposal(id: string, before: string, after: string): Proposal {
  return {
    id,
    modeId: 'm1',
    kind: 'wrong_answer',
    rationale: 'r',
    layer: 'L1',
    manifest: {
      evidence: ['case:a'],
      hypothesis: '没规定输出格式',
      prediction: 'a 应转为通过',
      risk: '可能变长',
    },
    patch: { target: 'agent:main', before, after },
  };
}

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-success-'));
  const w = (rel: string, text: string): void => {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text, 'utf8');
  };
  w('agents/main.md', '---\nname: main\nversion: 1\ndescription: 主 agent\n---\n你是执行者。\n');
  w('evals/a.md', '---\nname: a\nexpect_contains: 结论\n---\n任务甲\n');
  return root;
}

function cycle(root: string, cycleId: string, p: Proposal, accepted: boolean): void {
  const dir = join(root, '.workspace', 'rsi', 'cycles');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${cycleId}.json`),
    JSON.stringify({
      cycleId,
      modes: [],
      proposals: [p],
      verified: [
        { proposal: p, baseline: report([]), candidate: report(['a']), gate: gate(['a']) },
      ],
      accepted: accepted ? [p] : [],
      rejected: [],
      baseline: report([]),
      dryRun: false,
      costUsd: 0,
      costKnown: true,
    }),
    'utf8',
  );
}

function journal(root: string, rows: readonly object[]): void {
  const dir = join(root, '.workspace', 'rsi');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'journal.jsonl'),
    `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`,
    'utf8',
  );
}

function entry(p: Proposal, at: number, status: 'accepted' | 'rejected') {
  return {
    at,
    proposalId: p.id,
    status,
    target: p.patch.target,
    before: p.patch.before,
    after: p.patch.after,
    reason: 'x',
    manifest: p.manifest,
    assetsBefore: 'fp-before',
    assetsAfter: 'fp-after',
    kind: 'asset' as const,
  };
}

describe('changeHunks：只给「改了哪里」', () => {
  it('单处改写 ⇒ 一行减、一行加，带上下文', () => {
    const diff = changeHunks('第一行\n旧写法\n第三行', '第一行\n新写法\n第三行');
    assert.equal(diff, '  第一行\n- 旧写法\n+ 新写法\n  第三行');
  });

  it('没有改动 ⇒ 空串（调用方据此不渲染那一节）', () => {
    assert.equal(changeHunks('同一份', '同一份'), '');
  });

  it('相隔很远的两处改动之间用 … 跳过未变的行', () => {
    const before = ['a', '旧1', 'b', 'c', 'd', 'e', '旧2', 'f'].join('\n');
    const after = ['a', '新1', 'b', 'c', 'd', 'e', '新2', 'f'].join('\n');
    const diff = changeHunks(before, after);
    assert.match(diff, /- 旧1\n\+ 新1/);
    assert.match(diff, /\n…\n/);
    assert.match(diff, /- 旧2\n\+ 新2/);
    assert.ok(!diff.includes('  d'), '中间那几行没变，不该出现在片段里');
  });

  it('超长片段截断并说明还有多少行', () => {
    const before = Array.from({ length: 40 }, (_, i) => `旧 ${i}`).join('\n');
    const after = Array.from({ length: 40 }, (_, i) => `新 ${i}`).join('\n');
    const diff = changeHunks(before, after, { context: 0, maxLines: 6 });
    assert.equal(diff.split('\n').length, 7);
    assert.match(diff, /还有 \d+ 行改动，已截断/);
  });
});

describe('successesOf：只认「兑现且落盘」的改动', () => {
  it('realized 的采纳 ⇒ 一段片段（含改动行）', () => {
    const root = project();
    const p = proposal('p-ok', '结论：处理中\n', '结论：已退款\n');
    cycle(root, '2026-03-01T00-00-00-000Z', p, true);
    journal(root, [entry(p, 1, 'accepted')]);
    const out = successesOf(loadConfig(root));
    assert.equal(out.length, 1);
    assert.equal(out[0]?.target, 'agent:main');
    assert.match(out[0]?.diff ?? '', /- 结论：处理中/);
    assert.match(out[0]?.diff ?? '', /\+ 结论：已退款/);
  });

  it('被门拒 / 没兑现的 ⇒ 不出现', () => {
    const root = project();
    const p = proposal('p-no', '旧\n', '新\n');
    cycle(root, '2026-03-02T00-00-00-000Z', p, false);
    journal(root, [entry(p, 1, 'rejected')]);
    assert.deepEqual(successesOf(loadConfig(root)), []);
  });

  it('只拧了 frontmatter（正文没变）⇒ 没有片段可给，跳过', () => {
    const root = project();
    const p = proposal('p-same', '同一份正文\n', '同一份正文\n');
    cycle(root, '2026-03-03T00-00-00-000Z', p, true);
    journal(root, [entry(p, 1, 'accepted')]);
    assert.deepEqual(successesOf(loadConfig(root)), []);
  });

  it('采纳后又被人工回滚 ⇒ 不出现（账本是 append-only，realized 那条还留着）', () => {
    const root = project();
    const p = proposal('p-back', '旧写法\n', '新写法\n');
    // 同一个 proposalId：先兑现（gate 说修好了一条），5 分钟后被回滚
    cycle(root, '2026-03-06T00-00-00-000Z', p, true);
    journal(root, [
      entry(p, 1, 'accepted'),
      { ...entry(p, 2, 'rejected'), reverted: true, reason: revertNoteOf(p.id, '修好 1 条') },
    ]);
    assert.deepEqual(
      successesOf(loadConfig(root)),
      [],
      '撤掉的改动不能出现在「成立过」里，否则与教训段自相矛盾',
    );
  });

  it('按时间取最近的 N 条', () => {
    const root = project();
    const old = proposal('p-old', 'a\n', 'b\n');
    const fresh = proposal('p-new', 'c\n', 'd\n');
    cycle(root, '2026-03-04T00-00-00-000Z', old, true);
    cycle(root, '2026-03-05T00-00-00-000Z', fresh, true);
    journal(root, [entry(old, 1, 'accepted'), entry(fresh, 2, 'accepted')]);
    const out = successesOf(loadConfig(root), 1);
    assert.deepEqual(
      out.map((s) => s.proposalId),
      ['p-new'],
      'limit 只留最近的一条',
    );
  });
});

describe('提示词里那一段', () => {
  it('空 ⇒ 一个字都不出现', () => {
    assert.equal(renderSuccesses([]), '');
  });

  it('三条约束写进正文：不照抄、不搬客户数据、无关别硬套', () => {
    const text = renderSuccesses([
      {
        proposalId: 'p1',
        target: 'agent:main',
        prediction: 'bill01 应转为通过',
        diff: '- 旧\n+ 新',
      },
    ]);
    assert.match(text, /改到 agent:main/);
    assert.match(text, /不要照抄原句/);
    assert.match(text, /不要搬用片段里的客户名/);
    assert.match(text, /无关就\*\*不要硬套\*\*/);
  });

  it('renderPrompt 带上这一段（与「试过但没成立」并存，不互相顶掉）', () => {
    const mode: FailureMode = {
      id: 'wrong_answer:x',
      kind: 'wrong_answer',
      signature: '结论不对',
      count: 1,
      cases: ['a'],
      samples: [
        {
          case: 'a',
          stopReason: 'end_turn',
          iterations: 1,
          tokens: 10,
          failures: ['expect_contains: 结论 不成立'],
          excerpt: '处理中',
          skills: [],
          subagents: [],
        },
      ],
      targets: [],
    };
    const text = renderPrompt({
      mode,
      current: '你是执行者。',
      lessons: [
        {
          proposalId: 'p0',
          target: 'agent:main',
          prediction: '会更短',
          reason: 'token 反而涨了',
          outcome: 'not_realized',
        },
      ],
      shrink: undefined,
      successes: [
        { proposalId: 'p1', target: 'agent:main', prediction: 'a 应转为通过', diff: '- 旧\n+ 新' },
      ],
    });
    assert.match(text, /已经试过、但没成立的方向/);
    assert.match(text, /成立过的改动/);
    assert.ok(
      text.indexOf('成立过的改动') < text.indexOf('## 当前正文'),
      '正样本要挨着「当前正文」，负样本在前',
    );
  });
});
