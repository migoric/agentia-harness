import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderReport } from '../../src/cli/render/render.js';
import { summarize } from '../../src/evals/report/report.js';
import type { CaseResult } from '../../src/evals/types.js';

/**
 * 终端报告里那行用例摘要。
 *
 * 测的只有一件事：**工具次数是可有可无的读数，不是必然为 0 的数字**。
 * 这里最容易犯的错是把 `undefined` 当成 `0` 打印 —— 于是「这一侧算不出来」
 * 与「跑了但一次都没调」在屏幕上变成同一句话，而这行正是人下判断的地方。
 */

function result(over: Partial<CaseResult> = {}): CaseResult {
  return {
    name: 'refund-shipped',
    task: '给订单 42 退款',
    passed: true,
    failures: [],
    tokens: 1650,
    costUsd: 0.01,
    iterations: 2,
    durationMs: 153,
    stopReason: 'end_turn',
    excerpt: '',
    skills: [],
    subagents: [],
    ...over,
  };
}

const lineOf = (over: Partial<CaseResult>): string =>
  renderReport(summarize([result(over)], 'fp-1', 'main@1'))
    .split('\n')
    .find((l) => l.startsWith('PASS') || l.startsWith('FAIL')) ?? '';

describe('终端报告 · 工具调用次数', () => {
  it('有读数就印在同一行的括号里', () => {
    const line = lineOf({ toolCalls: 3 });
    assert.match(line, /\(1650 token \$0\.010, 2 轮, 3 工具\)/);
  });

  it('0 照印 —— 跑了但没调，本身是结论', () => {
    assert.match(lineOf({ toolCalls: 0 }), /, 0 工具\)/);
  });

  it('没读数就整段不印，不留 `0 工具`（那是把「不知道」说成「没调」）', () => {
    const line = lineOf({});
    assert.match(line, /\(1650 token \$0\.010, 2 轮\)/);
    assert.doesNotMatch(line, /工具/);
  });

  it('失败行同样带工具次数（失败用例更需要知道它有没有动手）', () => {
    const line = lineOf({ passed: false, failures: ['正文缺少 "x"'], toolCalls: 1 });
    assert.match(line, /^FAIL/);
    assert.match(line, /, 1 工具\)/);
  });
});
