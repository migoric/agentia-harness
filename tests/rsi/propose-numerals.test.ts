import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { numeralsIn, numeralsInHints, renderNumerals } from '../../src/rsi/propose/numerals.ts';
import { renderPrompt } from '../../src/rsi/propose/propose-prompt.ts';
import type { FailureMode, FailureSample } from '../../src/rsi/types.ts';

describe('numeralsIn：正文里的数字', () => {
  it('抽出限额并带行号与上下文', () => {
    const body = [
      '# 报销政策',
      '',
      '- 餐饮：单次 **300 元以内**（含）合规。',
      '- 交通：单次 500 元以内（含）合规。',
    ].join('\n');
    const facts = numeralsIn(body);
    assert.deepEqual(
      facts.map((f) => [f.value, f.line]),
      [
        ['300', 3],
        ['500', 4],
      ],
    );
    assert.match(facts[0]?.context ?? '', /餐饮/);
  });

  it('单据编号里的数字不算量级（A-201 / R-31 / v1.2 都要排除）', () => {
    const facts = numeralsIn('单号 A-201，订单 R-31，接口 v1.2，限额 200 元');
    assert.deepEqual(
      facts.map((f) => f.value),
      ['200'],
    );
  });

  it('小数整体命中，不会被拆成两段', () => {
    const facts = numeralsIn('超时上限 3.5 秒，重试 2 次');
    assert.deepEqual(
      facts.map((f) => f.value),
      ['3.5', '2'],
    );
  });

  it('0 与 1 是计数噪声，不列（失败描述里遍地都是）', () => {
    const facts = numeralsIn('最多 1 次，至少 0 条，限额 300 元');
    assert.deepEqual(
      facts.map((f) => f.value),
      ['300'],
    );
  });

  it('同一个数出现两次只列首次，且保留首次的行号', () => {
    const facts = numeralsIn('限额 300 元\n…\n又一次 300 元');
    assert.equal(facts.length, 1);
    assert.equal(facts[0]?.line, 1);
  });

  it('按出现顺序截断（靠前的限额更可能是判定规则）', () => {
    const body = Array.from({ length: 12 }, (_v, i) => `阈值 ${(i + 2) * 10} 元`).join('\n');
    assert.equal(numeralsIn(body).length, 8);
  });
});

describe('numeralsInHints：失败证据里的数字', () => {
  it('从断言失败描述里抽数，跳过计数噪声与单号', () => {
    const values = numeralsInHints([
      '外部状态 "expenses.A-201.status" 是 "approved"，期望 "pending"',
      '工具 "approve_expense" 调用 1 次，期望恰好 0 次（2/3 次）',
    ]);
    // 201 是单号片段，1/0 是噪声；剩 2、3 是采样刻度（无害，模型不会当限额）
    assert.deepEqual(values, ['2', '3']);
  });

  it('金额本身要留下 —— 那正是判断阈值写错的证据', () => {
    const values = numeralsInHints(['单号 A-201，金额 250 元，限额 300 元']);
    assert.deepEqual(values, ['250', '300']);
  });
});

describe('renderNumerals：整节的出没', () => {
  const body = '- 餐饮：单次 300 元以内合规。';
  const hints = ['消费 250 元，期望判为不合规'];

  it('两边都有数字 ⇒ 出现，并点名「改那个数字」', () => {
    const s = renderNumerals(body, hints);
    assert.match(s, /正文里的数字/);
    assert.match(s, /`300`（第 1 行）/);
    assert.match(s, /`250`/);
    assert.match(s, /改那个数字/);
  });

  it('正文没有数字 ⇒ 整节不出现（没东西可改，该走加规则那条路）', () => {
    assert.equal(renderNumerals('按政策审，不合规就说清原因。', hints), '');
  });

  it('证据里没有数字 ⇒ 整节不出现（列出来是噪声）', () => {
    assert.equal(renderNumerals(body, ['正文缺少 "超出"']), '');
  });

  it('证据里只有噪声数字（0/1）⇒ 也不出现', () => {
    assert.equal(renderNumerals(body, ['工具调用 1 次，期望 0 次']), '');
  });
});

describe('renderPrompt：证据里的数也从实际输出里取', () => {
  /**
   * 真机形状（`examples/rsi-ledger` 的 ledger02-meal-over[A-201]）：
   * 断言失败描述里只有状态与工具次数，金额与「300 元上限」都在模型的输出里。
   * 只抽 `failures` 时证据侧只剩采样刻度，这一节等于没写。
   */
  const sample: FailureSample = {
    case: 'ledger02-meal-over[A-201]',
    failures: [
      '外部状态 "expenses.A-201.status" 是 "approved"，期望 "pending"',
      '工具 "approve_expense" 调用 1 次，期望恰好 0 次',
    ],
    stopReason: 'end_turn',
    tokens: 1200,
    iterations: 4,
    excerpt:
      '结论：这张报销单合规，已通过并入账，金额 250 元。依据：餐饮科目单次限额为 300 元，250 元未超限。',
    skills: ['expense_policy'],
    subagents: [],
  };
  const mode: FailureMode = {
    id: 'omission:test',
    kind: 'omission',
    signature: '外部状态没改:status',
    count: 1,
    cases: [sample.case],
    samples: [sample],
    targets: [],
  };
  const current = '- 餐饮：单次 **300 元以内**（含）合规。';

  it('excerpt 里的金额进「失败证据里出现」那一行', () => {
    const out = renderPrompt({ mode, current, lessons: [], shrink: undefined });
    assert.match(out, /正文里的数字/);
    assert.match(out, /失败证据里出现：.*`250`/, '金额只在输出里，不抽 excerpt 就永远看不到它');
  });

  it('正文里的上限带行号列出，供模型对照', () => {
    const out = renderPrompt({ mode, current, lessons: [], shrink: undefined });
    assert.match(out, /`300`（第 1 行）/);
  });
});
