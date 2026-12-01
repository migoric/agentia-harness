import { type StruggleSignals, struggleSignals, type Trace } from '@migor/agentia';
import type { CaseResult } from '../types.js';

/**
 * 挣扎信号 —— 「断言过了，但过程很费劲」的机械证据。
 *
 * 读数来自 agentia `struggleSignals(trace)`（四个计数），这里去掉 traceId 落进
 * `CaseResult.struggle`。它存在的理由：eval 只采集**断言失败**，于是「同一工具连错
 * 三次才成功 / 压缩后立刻把刚压掉的又读回来」这类浪费永远进不了 RSI 的视野 ——
 * 答案是对的，门打勾，token 照烧。
 *
 * 判据（`isStruggle`）只要**任一信号为正**就算：这几个计数在正常run里都应该是 0，
 * 出现一次就值得看。不设阈值是为了不把「重复读一次」这种最轻的信号压掉 ——
 * 消融与归因需要的是完整的分布，不是已经筛过的。
 */
export type StruggleSummary = Omit<StruggleSignals, 'traceId'>;

/** 这条用例有没有挣扎信号（无 trace / 老报告 → false） */
export function struggleOf(c: CaseResult): StruggleSummary | undefined {
  return c.struggle;
}

/** 四个计数之和 —— 一个人读的比较口径；没有读数时为 undefined（不是 0） */
export function struggleScore(s: StruggleSummary | undefined): number | undefined {
  if (s === undefined) return undefined;
  return s.toolErrors + s.toolRecoveries + s.repeatedInputs + s.rereadsAfterCompaction;
}

/** 一句话描述（进失败样本的 failures、进提案提示词） */
export function describeStruggle(s: StruggleSummary): string {
  const parts: string[] = [];
  if (s.toolRecoveries > 0) parts.push(`同一工具连错后恢复 ${s.toolRecoveries} 次`);
  if (s.rereadsAfterCompaction > 0) parts.push(`压缩后重读 ${s.rereadsAfterCompaction} 次`);
  if (s.repeatedInputs > 0) parts.push(`重复调用 ${s.repeatedInputs} 次`);
  if (s.toolErrors > 0) parts.push(`工具失败 ${s.toolErrors} 次`);
  return parts.length === 0 ? '无' : parts.join('、');
}

/**
 * 从 trace 算出 `CaseResult.struggle` 那一个字段（条件展开用）。
 * 全 0 也落字段：0 = 「有 trace、确认没有」，与「没 trace 所以不知道」是两回事。
 */
export function struggleField(trace: Trace): { readonly struggle: StruggleSummary } {
  const { traceId: _traceId, ...rest } = struggleSignals(trace);
  return { struggle: rest };
}

/** 信号**种类**（不带计数）—— 归因签名用：同样坏法的样本要落到同一个桶里 */
export function struggleKinds(s: StruggleSummary): string {
  const kinds: string[] = [];
  if (s.toolRecoveries > 0) kinds.push('连错后恢复');
  if (s.rereadsAfterCompaction > 0) kinds.push('压缩后重读');
  if (s.repeatedInputs > 0) kinds.push('重复调用');
  if (s.toolErrors > 0) kinds.push('工具失败');
  return `过程挣扎：${kinds.join('、') || '无'}`;
}
