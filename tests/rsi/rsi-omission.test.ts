/**
 * 「该做没做」—— 话已经说完了，世界没变。
 *
 * 这类失败此前被归到 `unknown`，于是**连提案候选都进不去**（真机 2026-11-30 第二轮：
 * b02 说了「已为你办理」，`invoices.INV-1002.status` 仍是 `unpaid`，而 top-3 被三条
 * 过程挣扎占满）。三处一起改，缺任何一处它还是修不到：
 *
 * 1. 归因认得出这种形状（`omission`），并让训练集与留出集里的同一形状聚成一类；
 * 2. 平票时「结果错」排在「过程费」前面 —— 否则它再准也被 top-N 截掉；
 * 3. 候选表把**决策者**放第一 —— 缺的指令只能在有权决定「做不做」的那份提示词里补，
 *    走过的技能只被咨询过，改它两轮也不会让状态变一下。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { discoverAssets } from '../../src/assets/discover.ts';
import { attribute, classify } from '../../src/rsi/detect/attribute.ts';
import { targetCandidates } from '../../src/rsi/propose/targets.ts';
import type { FailureSample } from '../../src/rsi/types.ts';

const EFFECT = (path: string, got = 'unpaid', want = 'pending_refund'): string =>
  `外部状态 "${path}" 是 "${got}"，期望 "${want}"`;

function sample(
  c: string,
  failures: string[],
  extra: { skills?: string[]; subagents?: string[]; routedTo?: string } = {},
): FailureSample {
  return {
    case: c,
    failures,
    stopReason: 'end_turn',
    tokens: 100,
    iterations: 2,
    excerpt: '输出',
    skills: extra.skills ?? [],
    subagents: extra.subagents ?? [],
    ...(extra.routedTo === undefined ? {} : { routedTo: extra.routedTo }),
  };
}

/** 最小工程：一个主 agent、一个子 agent、一个技能 */
function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-omission-'));
  const w = (rel: string, text: string): void => {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text, 'utf8');
  };
  w(
    'agents/main.md',
    '---\nname: main\nversion: 1\ndescription: 客服中枢\n---\n你自己判断怎么做。\n',
  );
  w(
    'agents/billing.md',
    '---\nname: billing\nversion: 1\ndescription: 账单专员\n---\n你答账单。\n',
  );
  w('skills/s/SKILL.md', '---\nname: s\ndescription: 政策判定\n---\n你判政策。\n');
  return root;
}

const assets = (): ReturnType<typeof discoverAssets> => {
  const root = project();
  return discoverAssets({
    skills: join(root, 'skills'),
    agents: join(root, 'agents'),
  });
};

describe('归因：「世界没变」是一个可命名的失败', () => {
  it('外部状态没改 ⇒ omission，签名保留字段名', () => {
    const { kind, signature } = classify(sample('b02', [EFFECT('invoices.INV-1002.status')]));
    assert.equal(kind, 'omission');
    // 只留最后一段：路径里的发票号是数据，不是坏法
    assert.equal(signature, '外部状态没改:status');
  });

  it('训练集与留出集的同一形状聚成一类（换一张发票号不该散成两个模式）', () => {
    const modes = attribute([
      sample('b02-refund-small', [EFFECT('invoices.INV-1002.status')]),
      sample('hold01-refund-small-en', [EFFECT('invoices.INV-1502.status')]),
      // 不同字段就是不同坏法：退款没落地 ≠ 工单没写
      sample('b08-log-ticket', [EFFECT('tickets.last', '（空）')]),
    ]);
    const refund = modes.find((m) => m.signature === '外部状态没改:status');
    assert.equal(refund?.kind, 'omission');
    assert.equal(refund?.count, 2);
    assert.deepEqual(refund?.cases, ['b02-refund-small', 'hold01-refund-small-en']);
    assert.equal(modes.find((m) => m.signature === '外部状态没改:last')?.count, 1);
  });

  it('判据/环境配错不算「该做没做」—— 那不是 agent 的错', () => {
    for (const text of [
      '外部状态里没有 "invoices.INV-1.status"（工具桩没写过这个键，或 seed 里也没给）',
      '外部状态「invoices.INV-1.status」无法验证：这次运行没有报回世界快照',
    ]) {
      const { kind } = classify(sample('bad', [text]));
      assert.notEqual(kind, 'omission', text);
      assert.equal(kind, 'unknown', text);
    }
  });

  it('同时答歪又没落地时，按事实判 omission（可机判的优先于措辞）', () => {
    const { kind } = classify(
      sample('mix', ['正文不匹配 /已退款/', EFFECT('invoices.INV-1.status')]),
    );
    assert.equal(kind, 'omission');
  });
});

describe('排序：结果错优先于过程费', () => {
  /**
   * 复刻真机那一轮的模式组合（count 全是 1）。此前平票只按 id 字典序，
   * `struggle:` < `unknown:` < `wrong_answer:` 恰好是字母序 ⇒ 三条挣扎占满 top-3，
   * 真正的两条结果失败一次都没进提案。
   */
  it('平票时 struggle 不能挤掉 omission 与 wrong_answer', () => {
    const modes = attribute([
      sample('b03', ['过程挣扎：重复调用 2 次'], { skills: ['s'], routedTo: 'main' }),
      sample('b05', ['过程挣扎：重复调用 1 次'], { skills: ['s'], routedTo: 'main' }),
      sample('b08', ['过程挣扎：重复调用 7 次'], { skills: ['s'], routedTo: 'main' }),
      sample('b02', [EFFECT('invoices.INV-1002.status')], { skills: ['s'], routedTo: 'main' }),
      sample('b01', ['正文不匹配 /12800/'], { routedTo: 'main' }),
    ]);
    const top2 = modes
      .slice(0, 2)
      .map((m) => m.kind)
      .sort();
    assert.deepEqual(top2, ['omission', 'wrong_answer']);
    // 挣扎不是被删了，只是排在后面
    assert.equal(modes.length, 5);
    assert.deepEqual(
      modes.slice(2).map((m) => m.kind),
      ['struggle', 'struggle', 'struggle'],
    );
  });

  it('count 仍是第一键：三条用例的挣扎排在一条用例的结果失败之前', () => {
    const modes = attribute([
      sample('a', ['过程挣扎：重复调用 1 次'], { skills: ['s'], routedTo: 'main' }),
      sample('b', ['过程挣扎：重复调用 1 次'], { skills: ['s'], routedTo: 'main' }),
      sample('c', ['过程挣扎：重复调用 1 次'], { skills: ['s'], routedTo: 'main' }),
      sample('d', [EFFECT('invoices.INV-1.status')], { skills: ['s'], routedTo: 'main' }),
    ]);
    assert.equal(modes[0]?.kind, 'struggle');
    assert.equal(modes[0]?.count, 3);
  });
});

describe('候选表：该做没做时，先改有决策权的那份', () => {
  it('omission ⇒ 主 agent 第一，技能退后，理由说清为什么', () => {
    const mode = attribute([
      sample('b02', [EFFECT('invoices.INV-1002.status')], {
        skills: ['s'],
        routedTo: 'main',
      }),
    ])[0];
    assert.ok(mode !== undefined);
    const cands = targetCandidates({ mode, assets: assets() });
    assert.deepEqual(
      cands.map((c) => c.key),
      ['agent:main', 'skill:s'],
    );
    assert.equal(cands[0]?.root, true);
    assert.match(cands[0]?.why ?? '', /该做没做/);
    assert.match(cands[0]?.why ?? '', /没有执行权/);
  });

  it('其它 kind 保持窄优先（这条改回去就等于每轮都改最宽的提示词）', () => {
    const mode = attribute([
      sample('e1', ['正文缺少 "结论"'], { skills: ['s'], routedTo: 'main' }),
    ])[0];
    assert.ok(mode !== undefined);
    assert.deepEqual(
      targetCandidates({ mode, assets: assets() }).map((c) => c.key),
      ['skill:s', 'agent:main'],
    );
  });

  it('决策者本来就在表里时抬到最前，不重复一条', () => {
    // 子 agent 被调用过、而它也是答话的那个：归因先把它收进 targets，root 也指它
    const mode = attribute([
      sample('b02', [EFFECT('invoices.INV-1002.status')], {
        skills: ['s'],
        subagents: ['billing'],
        routedTo: 'billing',
      }),
    ])[0];
    assert.ok(mode !== undefined);
    const keys = targetCandidates({ mode, assets: assets() }).map((c) => c.key);
    assert.deepEqual(keys, ['agent:billing', 'skill:s']);
    assert.equal(new Set(keys).size, keys.length);
  });
});
