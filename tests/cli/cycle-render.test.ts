import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { budgetLine } from '../../src/cli/commands/rsi/cycle-render.js';
import type { CycleReport } from '../../src/rsi/cycle/cycle-report.js';

/**
 * 预算行里那个数**是下界还是估算**。
 *
 * 这一行曾经与上一行「本轮成本」口径不一致：成本行印「账单下界 0.76 CNY」，
 * 预算行印「累计已花 $0.1070 / 上限 $0.3000」—— 同一个数，一处说是下界，一处像是
 * 精确值。差别不是排版：读者会拿它算「还剩 64% 额度」，而真实花费可能已经翻倍。
 *
 * 判据必须是 `costKnown === false && billed !== undefined`。只看 `billed` 会把
 * 「模型已定价、账单只用来校准」误标成下界 —— 那种情况下 `spentUsd` 是估算值，
 * 标下界等于把精度说低了，同样误导。
 */

function report(over: Partial<CycleReport> = {}): CycleReport {
  return {
    cycleId: '2026-12-03T07-08-38-836Z',
    path: '.workspace/rsi/cycles/2026-12-03T07-08-38-836Z.json',
    modes: [],
    proposals: [],
    verified: [],
    accepted: [],
    rejected: [],
    baseline: undefined,
    dryRun: false,
    costUsd: 0.107042,
    costKnown: false,
    budget: {
      limitUsd: 0.3,
      limitTokens: 500_000,
      spentUsd: 0.107042,
      spentTokens: 273_732,
      stopped: false,
    },
    ...over,
  };
}

const BILLED = { currency: 'CNY', amount: 0.76, usd: 0.107042, perUsd: 7.1 } as const;

describe('轮次回执 · 预算行', () => {
  it('模型未定价 + 有账单 ⇒ 累计已花带「下界」', () => {
    const line = budgetLine(report({ billed: BILLED }));
    assert.match(line ?? '', /累计已花（下界） \$0\.1070 \/ 上限 \$0\.3000/);
    assert.match(line ?? '', /273732 \/ 500000 token/);
  });

  it('读数可信时不下标 —— 估算不是下界', () => {
    const line = budgetLine(report({ costKnown: true, billed: BILLED }));
    assert.match(line ?? '', /累计已花 \$0\.1070/);
    assert.doesNotMatch(line ?? '', /下界/);
  });

  it('没有账单 ⇒ 不下标（此时下界这件事无来源）', () => {
    const line = budgetLine(report({ costKnown: false }));
    assert.doesNotMatch(line ?? '', /下界/);
  });

  it('只设 token 闸 ⇒ 不出现「累计已花」', () => {
    const line = budgetLine(
      report({
        budget: { limitTokens: 500_000, spentUsd: 0.107042, spentTokens: 273_732, stopped: false },
      }),
    );
    assert.equal(line, '预算：273732 / 500000 token');
  });

  it('没设上限 ⇒ 整行缺席（不是印一个空行）', () => {
    assert.equal(budgetLine(report({ budget: undefined })), undefined);
  });

  it('blind 停机与下界并存：两个结论各说各的', () => {
    const line = budgetLine(
      report({
        budget: {
          limitUsd: 0.3,
          spentUsd: 0.107042,
          spentTokens: 273_732,
          stopped: true,
          stoppedBy: 'blind',
        },
      }),
    );
    assert.match(line ?? '', /读不出成本/);
  });
});
