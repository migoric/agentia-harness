/**
 * 可归因率 —— 「这条改动没修好任何用例，但它让下一轮能指出病根」。
 *
 * 四条判据各有一个用例，另加两条**不该成立**的形状（补丁自己写了一句新的错、
 * 把能定位的弄成定位不到）。后两条是这道口子的护栏：没有它们，「可诊断性」会变成
 * 「往正文里塞一句复述旧错的话」就能换一次采纳。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { discoverAssets } from '../../src/assets/discover.js';
import type { AssetSet } from '../../src/assets/types.js';
import type { EvalReport } from '../../src/evals/types.js';
import { attributionGain } from '../../src/rsi/verify/attribution.js';

const EFFECT = (got: string, want: string): string =>
  `外部状态 "orders.S-1.supplier" 是 "${got}"，期望 "${want}"`;
const ACTUAL = '新元商贸';
const WANT = '晨光乳业';

/** 一份只有一条失败用例的报告；`failures` 决定归因能不能认出「实际/期望」 */
function report(failures: readonly string[], passed = false): EvalReport {
  return {
    total: 1,
    passed: passed ? 1 : 0,
    passRate: passed ? 1 : 0,
    tokens: 100,
    costUsd: 0,
    costKnown: false,
    agent: 'main',
    skillHits: [],
    assetFingerprint: 'x',
    cases: [
      {
        name: 'c1',
        task: '下单',
        passed,
        failures,
        tokens: 100,
        costUsd: undefined,
        iterations: 1,
        durationMs: 1,
        stopReason: 'end_turn',
        excerpt: '',
        // 这条用例走过那份技能 —— 归因只认「走过的资产」
        skills: ['supplier_policy'],
        subagents: [],
      },
    ],
  };
}

/** 一份技能正文；`agentBody` 固定，只变技能那一份 */
function assetsWith(skillBody: string): AssetSet {
  const root = mkdtempSync(join(tmpdir(), 'harness-attrib-'));
  const w = (rel: string, text: string): void => {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text, 'utf8');
  };
  w('agents/main.md', '---\nname: main\nversion: 1\ndescription: 补货\n---\n你负责补货。\n');
  w(
    'skills/supplier_policy/SKILL.md',
    `---\nname: supplier_policy\ndescription: 找谁\n---\n${skillBody}\n`,
  );
  return discoverAssets({ skills: join(root, 'skills'), agents: join(root, 'agents') });
}

/** 说反了的那一行（存在、且没有被「两条路都覆盖」抵消） */
const WRONG_LINE = `- 首选 ${ACTUAL} —— 单价 6.5 元，是所有供应商里最低的。`;
/** 让 `coversBothSides` 成立的那一行：它独立给出 B 的处置，于是整份资产不算说反 */
const INDEPENDENT_LINE = `- ${WANT} 是独立供应商，报价另算。`;

const BASELINE_BODY = [WRONG_LINE, INDEPENDENT_LINE].join('\n');

describe('可归因率：只在「两次都失败」的用例上比', () => {
  it('删掉那句把它抵消掉的声明 ⇒ 仍然说反的那一行变得可指认，算收益', () => {
    const gain = attributionGain({
      baseline: report([EFFECT(ACTUAL, WANT)]),
      baselineAssets: assetsWith(BASELINE_BODY),
      // 候选正文只剩那一句错话（引用行在基线正文里原样存在）
      candidate: report([EFFECT(ACTUAL, WANT)]),
      candidateAssets: assetsWith(WRONG_LINE),
    });
    assert.equal(gain.failing, 1);
    assert.equal(gain.before, 0);
    assert.equal(gain.after, 1);
    assert.deepEqual(gain.gained, ['c1']);
    assert.deepEqual(gain.lost, []);
    assert.equal(gain.ok, true);
    assert.match(gain.reason, /可归因率 0\/1 → 1\/1/);
    assert.match(gain.reason, /不是修好，是让下一轮能修/);
  });

  it('补丁自己写了一句复述旧错的话 ⇒ 不算收益（新句子不认）', () => {
    const gain = attributionGain({
      baseline: report([EFFECT(ACTUAL, WANT)]),
      // 基线正文里根本没有那个值 —— 没得指认
      baselineAssets: assetsWith('- 供应商按报价择优。'),
      candidate: report([EFFECT(ACTUAL, WANT)]),
      // 候选把旧口径复述了一遍：归因于是指着这句**新写的**话
      candidateAssets: assetsWith(`- 过去沿用 ${ACTUAL} 的低价口径。`),
    });
    assert.equal(gain.before, 0);
    assert.equal(gain.after, 0);
    assert.equal(gain.ok, false);
    assert.match(gain.reason, /没有一条失败由「定位不到」变成「定位到」/);
  });

  it('把能定位的弄成定位不到 ⇒ 不算收益，且理由点明（写成失败线索）', () => {
    const gain = attributionGain({
      baseline: report([EFFECT(ACTUAL, WANT)]),
      baselineAssets: assetsWith(WRONG_LINE),
      candidate: report([EFFECT(ACTUAL, WANT)]),
      candidateAssets: assetsWith('- 供应商按报价择优。'),
    });
    assert.equal(gain.before, 1);
    assert.equal(gain.after, 0);
    assert.deepEqual(gain.lost, ['c1']);
    assert.equal(gain.ok, false);
    assert.match(gain.reason, /由「能定位」变成「定位不到」/);
  });

  it('候选已经修好的那条不进分母（它走 fixedCases 那条路，不该被算两次）', () => {
    const gain = attributionGain({
      baseline: report([EFFECT(ACTUAL, WANT)]),
      baselineAssets: assetsWith(BASELINE_BODY),
      candidate: report([], true),
      candidateAssets: assetsWith(WRONG_LINE),
    });
    assert.equal(gain.failing, 0);
    assert.equal(gain.ok, false);
  });

  it('归因认不出的失败（没有实际/期望对）既不涨也不跌', () => {
    const gain = attributionGain({
      baseline: report(['正文缺少 "P1"']),
      baselineAssets: assetsWith(BASELINE_BODY),
      candidate: report(['正文缺少 "P1"']),
      candidateAssets: assetsWith(WRONG_LINE),
    });
    assert.equal(gain.failing, 1);
    assert.equal(gain.before, 0);
    assert.equal(gain.after, 0);
    assert.equal(gain.ok, false);
  });
});
