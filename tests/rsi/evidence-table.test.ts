/**
 * 证据表 —— 三件事：只算**采纳的那一条**的翻转、下界读数不进比值、缺口如实说。
 *
 * 这张表的价值全在口径上：它要回答「这一轮值不值」，而最容易让它说假话的两种
 * 写法都是「多一点」—— 把三个候选的 `fixedCases` 加起来（试过的算买到）、
 * 把下界当总量去除（效率被高估）。所以这里逐条钉住。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../../src/config/index.js';
import { evidenceTable } from '../../src/rsi/record/evidence-table.js';

interface CycleSpec {
  readonly id: string;
  readonly verified: readonly {
    readonly proposalId: string;
    readonly fixed: readonly string[];
    readonly holdout?: 'pass' | 'fail';
    readonly skipped?: string;
    readonly gained?: readonly string[];
  }[];
  readonly accepted: readonly string[];
  readonly costUsd?: number;
  readonly costKnown?: boolean;
  readonly tokens?: number;
  readonly dryRun?: boolean;
  readonly failing?: number;
}

function project(cycles: readonly CycleSpec[]): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-evidence-'));
  const dir = join(root, '.workspace', 'rsi', 'cycles');
  mkdirSync(dir, { recursive: true });
  for (const c of cycles) {
    const cases = Array.from({ length: c.failing ?? 0 }, (_, i) => ({
      name: `f${i}`,
      task: 't',
      passed: false,
      failures: ['x'],
      tokens: 1,
      costUsd: undefined,
      iterations: 1,
      durationMs: 1,
      stopReason: 'end_turn',
      excerpt: '',
      skills: [],
      subagents: [],
    }));
    writeFileSync(
      join(dir, `${c.id}.json`),
      JSON.stringify({
        cycleId: c.id,
        dryRun: c.dryRun ?? false,
        modes: [],
        verified: c.verified.map((v) => ({
          proposal: { id: v.proposalId, kind: 'omission', patch: { target: 'agent:main' } },
          baseline: {
            total: 0,
            passed: 0,
            passRate: 0,
            tokens: 0,
            costUsd: 0,
            costKnown: false,
            cases: [],
            assetFingerprint: '',
            agent: 'main',
            skillHits: [],
          },
          candidate: {
            total: 0,
            passed: 0,
            passRate: 0,
            tokens: 0,
            costUsd: 0,
            costKnown: false,
            cases: [],
            assetFingerprint: '',
            agent: 'main',
            skillHits: [],
          },
          gate: { ok: true, code: 'pass', reason: 'r', fixedCases: v.fixed },
          ...(v.holdout === undefined
            ? {}
            : { holdout: { gate: { ok: v.holdout === 'pass', code: 'pass', reason: 'h' } } }),
          ...(v.skipped === undefined ? {} : { holdoutSkipped: v.skipped }),
          ...(v.gained === undefined
            ? {}
            : {
                attribution: {
                  ok: v.gained.length > 0,
                  reason: 'g',
                  failing: 1,
                  before: 0,
                  after: v.gained.length,
                  gained: v.gained,
                  lost: [],
                },
              }),
        })),
        accepted: c.accepted.map((id) => ({ id })),
        rejected: [],
        baseline: {
          total: 0,
          passed: 0,
          passRate: 0,
          tokens: 0,
          costUsd: 0,
          costKnown: false,
          cases,
          assetFingerprint: '',
          agent: 'main',
          skillHits: [],
        },
        ...(c.costUsd === undefined ? {} : { costUsd: c.costUsd }),
        ...(c.costKnown === undefined ? {} : { costKnown: c.costKnown }),
        ...(c.tokens === undefined ? {} : { tokens: c.tokens }),
      }),
      'utf8',
    );
  }
  return root;
}

describe('证据表', () => {
  it('翻转只算采纳的那一条（验过没落盘的不算买到）', () => {
    const root = project([
      {
        id: '2026-12-06T10-00-00-000Z',
        // 三个候选各修一条：只有第二个落盘
        verified: [
          { proposalId: 'p1', fixed: ['a'] },
          { proposalId: 'p2', fixed: ['b', 'c'] },
          { proposalId: 'p3', fixed: ['d'] },
        ],
        accepted: ['p2'],
        costUsd: 0.4,
        costKnown: true,
      },
    ]);
    const t = evidenceTable(loadConfig(root));
    assert.equal(t.rows[0]?.verified, 3);
    assert.equal(t.rows[0]?.fixed, 2, '把三份 fixedCases 加起来会把「试过」写成「买到」');
    assert.equal(t.totals.fixed, 2);
    assert.equal(t.totals.usdPerFixed, 0.2);
  });

  it('下界读数（costKnown=false）不进比值，但总量仍然给出来并标 ~', () => {
    const root = project([
      {
        id: '2026-12-06T10-00-00-000Z',
        verified: [{ proposalId: 'p1', fixed: ['a'] }],
        accepted: ['p1'],
        costUsd: 0.4,
        costKnown: false,
      },
      {
        id: '2026-12-06T11-00-00-000Z',
        verified: [{ proposalId: 'p2', fixed: ['b'] }],
        accepted: ['p2'],
        costUsd: 0.2,
        costKnown: true,
      },
    ]);
    const t = evidenceTable(loadConfig(root));
    assert.equal(t.lowerBoundCycles, 1);
    assert.equal(t.totals.usdKnownCycles, 1);
    // 只有第二轮读数完整：0.2 美元换 1 条翻转
    assert.equal(t.totals.usdPerFixed, 0.2);
    // 浮点相加：0.4 + 0.2 在这里是 0.6000000000000001，比较要给容差
    assert.ok(Math.abs(t.totals.usd - 0.6) < 1e-9);
    assert.match(t.note, /只有下界读数/);
  });

  it('没有美元读数的轮次不算「免费」，只算「不知道」', () => {
    const root = project([
      {
        id: '2026-12-06T10-00-00-000Z',
        verified: [{ proposalId: 'p1', fixed: ['a'] }],
        accepted: ['p1'],
      },
    ]);
    const t = evidenceTable(loadConfig(root));
    assert.equal(t.rows[0]?.usd, undefined);
    assert.equal(t.totals.usd, 0);
    assert.equal(t.totals.usdPerFixed, undefined);
    assert.equal(t.totals.usdKnownCycles, 0);
    assert.match(t.note, /没有美元读数/);
  });

  it('留出集：被否掉的那条不算「这一轮的留出集没过」', () => {
    const root = project([
      {
        id: '2026-12-06T10-00-00-000Z',
        verified: [
          // 这条验了留出集、没过 —— 但它本来也没被采纳，不是事故
          { proposalId: 'p1', fixed: [], holdout: 'fail' },
          { proposalId: 'p2', fixed: ['a'], holdout: 'pass' },
        ],
        accepted: ['p2'],
      },
    ]);
    assert.equal(evidenceTable(loadConfig(root)).rows[0]?.holdout, 'pass');
  });

  it('「没验成」与「没配」分开记（混一起会让覆盖率偏高）', () => {
    const root = project([
      {
        id: '2026-12-06T10-00-00-000Z',
        verified: [{ proposalId: 'p1', fixed: ['a'], skipped: '批次用完' }],
        accepted: ['p1'],
      },
      {
        id: '2026-12-06T11-00-00-000Z',
        verified: [{ proposalId: 'p2', fixed: ['b'] }],
        accepted: ['p2'],
      },
    ]);
    const rows = evidenceTable(loadConfig(root)).rows;
    assert.deepEqual(
      rows.map((r) => r.holdout),
      ['skipped', 'none'],
    );
  });

  it('可归因率的涨幅进表（它是唯一「不修用例也算收益」的读数）', () => {
    const root = project([
      {
        id: '2026-12-06T10-00-00-000Z',
        verified: [{ proposalId: 'p1', fixed: [], gained: ['x', 'y'] }],
        accepted: ['p1'],
      },
    ]);
    assert.equal(evidenceTable(loadConfig(root)).rows[0]?.attributionGained, 2);
  });

  it('没有轮次记录时说清「先跑一轮」，不给一张空表', () => {
    const root = mkdtempSync(join(tmpdir(), 'harness-evidence-empty-'));
    const t = evidenceTable(loadConfig(root));
    assert.deepEqual(t.rows, []);
    assert.match(t.note, /先跑一轮/);
    assert.equal(t.totals.usdPerFixed, undefined);
  });
});
