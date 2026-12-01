import { HarnessError } from '../../errors.js';
import type { FailureMode } from '../types.js';
import { maxAfterChars } from './propose-prompt.js';

/**
 * 提案的**机器判据**（与 `propose.ts` 拆开，因为它一条都不需要模型）。
 *
 * 这两件事都是「提案本身就是坏的」，跑一遍评测才发现要花掉整整一轮的钱：
 * 空正文、没改动、扩到三倍、把 frontmatter 一起交上来。四条都在调模型之后、
 * 跑评测之前判 —— 它们的共同点是**可以立刻证伪**。
 */

/** 模型习惯包 ``` 围栏；剥掉它，否则正文里会混进 Markdown 代码块标记 */
export function stripFence(text: string): string {
  const m = /^```[a-zA-Z]*\n([\s\S]*?)\n```$/.exec(text.trim());
  return (m?.[1] ?? text).trim();
}

export function assertSaneProposal(
  mode: FailureMode,
  before: string,
  after: string,
  target: string,
): void {
  if (after.trim() === '') {
    throw new HarnessError('rsi.no_signal', `提案把 ${target} 改成空正文（模式 ${mode.id}）`);
  }
  if (after.trim() === before.trim()) {
    throw new HarnessError('rsi.no_signal', `提案没有实际改动 ${target}（模式 ${mode.id}）`);
  }
  const limit = maxAfterChars(before);
  if (after.trim().length > limit) {
    throw new HarnessError(
      'rsi.no_signal',
      `提案把 ${target} 扩张到 ${after.trim().length} 字（原文 ${before.trim().length}，上限 ${limit}）` +
        ' —— 超出这个量级几乎总是模型在复述任务而非改进',
    );
  }
  if (after.trimStart().startsWith('---')) {
    throw new HarnessError('rsi.no_signal', `提案把 frontmatter 一起输出了（${target}）`);
  }
}
