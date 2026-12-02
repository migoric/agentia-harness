/**
 * 委派读数（S1）与「空手委派」类目（S3）。
 *
 * 这一组测试本身就是 0.8.0 那个 bug 的回归守卫：子 agent 没挂工具 ⇒ 每次委派都空手
 * ⇒ 结构优化把委派删干净，而报告里**一个字都看不出来**。给子 agent 挂上一个工具之后，
 * 同一个读数必须归零。
 *
 * 夹具里的 `'tool.input'` 是**字面量**，这是刻意的（AGENTS.md：夹具必须是独立证人）：
 * 生产代码从 `@migor/agentia` import 常量，夹具写死字面量 —— 上游改名时生产侧跟着变、
 * 夹具不变，这条行为断言才会红。
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Span, Trace } from '@migor/agentia';
import { renderReport } from '../../src/cli/render/render.ts';
import { summarize } from '../../src/evals/report/report.ts';
import type { CaseResult } from '../../src/evals/types.ts';
import { attribute } from '../../src/rsi/detect/attribute.ts';
import { delegationStats } from '../../src/run/trace/trace-read.ts';

const USAGE = {
  inputTokens: 10,
  outputTokens: 5,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
};

function span(over: Partial<Span> & { spanId: string; kind: Span['kind'] }): Span {
  return {
    traceId: 't1',
    parentSpanId: null,
    name: over.spanId,
    startedAt: 0,
    status: 'ok',
    attributes: {},
    events: [],
    ...over,
  };
}

function trace(spans: readonly Span[]): Trace {
  return {
    traceId: 't1',
    rootSpanId: 'root',
    spans: [...spans],
    status: 'ok',
    totalUsage: USAGE,
  };
}

/** 子 agent 的 capability span + 它自己的一次模型往返；`tools` 决定那次往返里有没有工具调用 */
function delegation(opts: { agent: string; tools: number; parent?: string }): Span[] {
  const id = `cap-${opts.agent}-${opts.parent ?? 'root'}`;
  return [
    span({
      spanId: id,
      kind: 'capability',
      name: opts.agent,
      parentSpanId: opts.parent ?? 'root',
      attributes: { subagent: true },
    }),
    span({
      spanId: `turn-${id}`,
      kind: 'llm.turn',
      name: 'claude-opus-5',
      parentSpanId: id,
      events: Array.from({ length: opts.tools }, (_, i) => ({
        name: 'tool.input',
        time: i,
        body: { tool: `t${i}` },
      })),
    }),
  ];
}

describe('委派读数', () => {
  it('子 agent 用过工具 ⇒ 不算空手（0.8.0 那个 bug 的守卫）', () => {
    const d = delegationStats(
      trace([span({ spanId: 'root', kind: 'run' }), ...delegation({ agent: 'access', tools: 1 })]),
    );
    assert.equal(d.delegations, 1);
    assert.equal(d.emptyDelegations, 0);
    assert.deepEqual(d.emptyHanded, []);
    assert.equal(d.depth, 1);
  });

  it('子 agent 一次工具都没调 ⇒ 记为空手，并点名是谁', () => {
    const d = delegationStats(
      trace([span({ spanId: 'root', kind: 'run' }), ...delegation({ agent: 'access', tools: 0 })]),
    );
    assert.equal(d.delegations, 1);
    assert.equal(d.emptyDelegations, 1);
    assert.deepEqual(d.emptyHanded, ['access']);
  });

  it('委派链的深度按层数算，不按次数算', () => {
    const d = delegationStats(
      trace([
        span({ spanId: 'root', kind: 'run' }),
        ...delegation({ agent: 'access', tools: 1 }),
        // A → B：B 的父是 A 的 capability span
        ...delegation({ agent: 'audit', tools: 1, parent: 'cap-access-root' }),
        ...delegation({ agent: 'notify', tools: 1 }),
      ]),
    );
    assert.equal(d.delegations, 3);
    assert.equal(d.depth, 2, '两条同层委派仍是 2 层');
  });

  it('没有委派 ⇒ 三个读数都是 0（不是缺席：这是「确认没委派」）', () => {
    const d = delegationStats(trace([span({ spanId: 'root', kind: 'run' })]));
    assert.deepEqual(d, { delegations: 0, emptyDelegations: 0, depth: 0, emptyHanded: [] });
  });
});

describe('报告把空手委派摆到第一眼', () => {
  function caseOf(over: Partial<CaseResult> = {}): CaseResult {
    return {
      name: 'a',
      task: 't',
      passed: false,
      failures: ['外部状态 "invoices.INV-1002.status" 是 unpaid，期望 paid'],
      tokens: 100,
      costUsd: 0.01,
      iterations: 1,
      durationMs: 5,
      stopReason: 'end_turn',
      excerpt: '',
      skills: [],
      subagents: ['access'],
      ...over,
    };
  }

  it('有委派且全空手 ⇒ 报告出现「空手」与排查方向', () => {
    const r = summarize(
      [
        caseOf({
          delegations: 2,
          emptyDelegations: 2,
          delegationDepth: 1,
          emptyHanded: ['access'],
        }),
      ],
      'fp',
      'main',
    );
    assert.deepEqual(r.delegation, { calls: 2, empty: 2 });
    const text = renderReport(r);
    assert.match(text, /委派：2 次/);
    assert.match(text, /空手/);
    assert.match(text, /tools \/ businessTools/);
  });

  it('给它挂上工具之后同一条读数归零，提示消失', () => {
    const r = summarize(
      [caseOf({ delegations: 2, emptyDelegations: 0, delegationDepth: 1 })],
      'fp',
      'main',
    );
    const text = renderReport(r);
    assert.match(text, /委派：2 次/);
    assert.doesNotMatch(text, /空手/);
  });

  it('一条都没报过读数 ⇒ 字段缺席（不知道 ≠ 没委派）', () => {
    assert.equal(summarize([caseOf()], 'fp', 'main').delegation, undefined);
  });
});

describe('委派形状的另外两条：没委派 / 派错人', () => {
  const sample = (over: Record<string, unknown> = {}) => ({
    case: 'r01',
    failures: ['外部状态 "invoices.INV-1002.status" 是 unpaid，期望 paid'],
    stopReason: 'end_turn',
    tokens: 10,
    iterations: 1,
    excerpt: '',
    skills: ['refund_policy'],
    subagents: [],
    ...over,
  });

  it('声明了 route 却一次没委派 ⇒ not_delegated，签名点名期望的那个子 agent', () => {
    const modes = attribute([sample({ expectRoute: 'access', delegations: 0 }) as never]);
    assert.equal(modes[0]?.kind, 'not_delegated');
    assert.match(modes[0]?.signature ?? '', /未委派:access/);
    // 候选表首位必须是期望的那个 agent —— 它连 subagents 都没进，不补这条就是空表
    assert.equal(modes[0]?.targets[0]?.target, 'agent:access');
    assert.deepEqual(modes[0]?.targets[0]?.cases, ['r01']);
  });

  it('委派了但落到别人身上 ⇒ wrong_target，签名写出「期望→实际」', () => {
    const modes = attribute([
      sample({
        expectRoute: 'access',
        routedTo: 'audit',
        delegations: 1,
        subagents: ['audit'],
      }) as never,
    ]);
    assert.equal(modes[0]?.kind, 'wrong_target');
    assert.match(modes[0]?.signature ?? '', /错派:access→audit/);
    // 期望的在前（改它的 description 划边界），实际被派到的留着（它也在抢活）
    assert.equal(modes[0]?.targets[0]?.target, 'agent:access');
    assert.ok(modes[0]?.targets.some((t) => t.target === 'agent:audit'));
  });

  it('没声明 route ⇒ 不判委派形状（不分派是合法配置）', () => {
    const modes = attribute([sample({ delegations: 0 }) as never]);
    assert.equal(modes[0]?.kind, 'omission');
  });

  it('派对了但最终由主 agent 作答 ⇒ 不算 wrong_target（routedTo 记的是作答者）', () => {
    // 真机读数（examples/rsi-relay）：tech 被派到了、用例也绿了，但 routedTo 恒为
    // 主 agent —— 主 agent 汇总子 agent 的结论再回复。拿 routedTo 判「派错人」会把
    // 每一次成功委派都写成错误。
    const modes = attribute([
      sample({
        expectRoute: 'tech',
        routedTo: 'triage',
        delegations: 2,
        emptyDelegations: 0,
        subagents: ['tech'],
      }) as never,
    ]);
    assert.notEqual(modes[0]?.kind, 'wrong_target');
    assert.equal(modes[0]?.kind, 'omission');
  });

  it('route 派对了但子 agent 空手 ⇒ 仍是 empty_handed（三条判据不互相抢）', () => {
    const modes = attribute([
      sample({
        expectRoute: 'access',
        routedTo: 'access',
        delegations: 1,
        emptyDelegations: 1,
        emptyHanded: ['access'],
        subagents: ['access'],
      }) as never,
    ]);
    assert.equal(modes[0]?.kind, 'empty_handed');
    assert.match(modes[0]?.signature ?? '', /空手委派:access/);
  });
});

describe('空手委派是一个独立的失败类目', () => {
  const sample = (over: Record<string, unknown> = {}) => ({
    case: 'b02',
    failures: ['外部状态 "invoices.INV-1002.status" 是 unpaid，期望 paid'],
    stopReason: 'end_turn',
    tokens: 10,
    iterations: 1,
    excerpt: '',
    skills: ['refund_policy'],
    subagents: ['access'],
    ...over,
  });

  it('全部委派都空手 ⇒ empty_handed，签名点名那个子 agent', () => {
    const modes = attribute([
      sample({
        delegations: 1,
        emptyDelegations: 1,
        emptyHanded: ['access'],
      }) as never,
    ]);
    assert.equal(modes[0]?.kind, 'empty_handed');
    assert.match(modes[0]?.signature ?? '', /空手委派:access/);
    // 候选表指向那个子 agent —— 改它才有用
    assert.ok(modes[0]?.targets.some((t) => t.target === 'agent:access'));
  });

  it('委派用了工具（哪怕结果仍不对）⇒ 不是空手类目，回到原来的归因', () => {
    const modes = attribute([
      sample({ delegations: 1, emptyDelegations: 0, emptyHanded: [] }) as never,
    ]);
    assert.equal(modes[0]?.kind, 'omission');
  });

  it('没报委派读数（老报告）⇒ 不猜，仍按「世界没变」归因', () => {
    const modes = attribute([sample() as never]);
    assert.equal(modes[0]?.kind, 'omission');
  });
});
