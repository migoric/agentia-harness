import { randomUUID } from 'node:crypto';
import type { Trace } from '@migor/agentia';
import { usageReported } from './cost.js';
import { delegationStats } from './trace-read.js';

/**
 * 从 trace 读出来的**零散事实** —— 从 `runner.ts` 拆出（400 行守卫）。
 *
 * 全是纯函数：给一条 trace，给一个数或一组数。放在这里而不是散在 Runner 里，
 * 是因为它们与「怎么跑」无关，只与「跑出来的东西怎么读」有关 —— 后者是可以单测的，
 * 而前者不是。委派读数（S1）也归这一处，理由相同。
 */

/** 一轮都没跑成时的占位 trace：没有 span、没有用量 —— 下游断言与成本口径照常工作 */
export function emptyTrace(): Trace {
  const id = randomUUID();
  return {
    traceId: id,
    rootSpanId: id,
    spans: [],
    status: 'error',
    totalUsage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    },
  };
}

export function tokensOf(trace: Trace): number {
  const u = trace.totalUsage;
  return u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheCreationTokens;
}

/**
 * 没有成本读数的两种病因（见 `RunOutcome.costNote`）—— run 与 runTurns 共用一份判定。
 * 返回结构体而不是 `CostNote`：那是 `runner.ts` 的类型，引它会让这两个模块成环。
 */
export function costNoteOf(trace: Trace): 'unreported' | 'unpriced' | undefined {
  if (!usageReported(trace)) return 'unreported';
  return trace.totalUsage.costEstimate === undefined ? 'unpriced' : undefined;
}

/**
 * 委派读数包一层：`run` / `runTurns` 两个出口共用一份字段映射。
 *
 * 不各写一遍的理由与报告层的其它并列字段相同：两处各写，迟早有一处漏掉某个字段，
 * 而漏掉的那一侧在报告里长得像「没有委派」—— 与「委派了但空手」是两种病。
 */
export function delegationFields(trace: Trace): {
  delegations: number;
  emptyDelegations: number;
  delegationDepth: number;
  emptyHanded: readonly string[];
} {
  const d = delegationStats(trace);
  return {
    delegations: d.delegations,
    emptyDelegations: d.emptyDelegations,
    delegationDepth: d.depth,
    emptyHanded: d.emptyHanded,
  };
}
