import type { BlameRef } from '../detect/blame.js';

/**
 * 病根提示词 —— 把「你说的那句与用例要的相反」摆到提案器面前。
 *
 * 单独成文件（而不是塞进 `propose-prompt.ts`）有两个理由：那份文件已经贴着 400 行的
 * 守卫，再放一段就超；而且这一节与「客观事实」那几节（工具清单、可改字段）不同，
 * 它是有条件的 —— 只有当前正文就是病根所在时才出现。
 */

/**
 * 病根有据可查时，允许的净增上限 —— 守卫（`sane-proposal.ts`）与提示词共用这一个数。
 *
 * 只写一处、另一处引用，才不会有「提示词说 25%、守卫按 30% 判」这种分叉，而那种分叉
 * 的症状是「模型照着提示词写、仍然被丢弃」。
 */
export const BLAME_PAD_GROWTH = 0.25;

/**
 * 只在这份正文**就是**病根所在时渲染（用 `current.includes(actual)` 判定，不额外透传
 * 目标名）：病根在别的资产上时，这一节会把模型引去改一份与它无关的正文。
 */
export function renderBlame(blame: BlameRef | undefined, current: string): string {
  if (blame === undefined) return '';
  if (blame.numeric === true) {
    if (!/\d/.test(current)) return '';
    return `
## 归因指出这是数值口径问题

用例要的是 **${blame.expected}**，照现在这套口径算出来是 **${blame.actual}**。数字是算出来
的，算法就在本文件里 —— 差额来自这里的某个常量或某条公式。

改它：把那个常量改对，或者把公式改成能算出 ${blame.expected} 的那一种。**不要**把口径
搬到别处重写一遍、再声明本文件作废：那样两份规则并存，谁先被读到谁算数，而这里的错数
下次还会算错。数值型失败只认这一种修法 —— 改到别的资产上会被直接丢弃、连验证都不跑。

`;
  }
  if (!current.includes(blame.actual)) return '';
  return `
## 归因已经定位到这一句

本文件里这一行在说反话：

> ${blame.quote}

它写的是 "${blame.actual}"，而用例要的是 "${blame.expected}"，并且这一行没有给后者
留位置。所以这次失败不是「模型不知道该做」，而是**它照着这一句做错了**。

修它就是改这一句：把 "${blame.actual}" 换成 "${blame.expected}"，或者给它加一个
条件（例如「满足某个前提时才用 "${blame.actual}"，否则用 "${blame.expected}"」）——
两种都行，选能覆盖更多用例的那种。

**不要用加流程绕开它。** 加一串核对步骤能让这一条用例变绿，但错规则还在，下一个遇到
它的场景会照样错，而且每一轮都多烧 token。为了挡住这种修法：这一稿的净增不得超过
原文的 ${Math.round(BLAME_PAD_GROWTH * 100)}%，否则会被直接丢弃、连验证都不会跑。
改这一句本身通常不增加字数。

`;
}
