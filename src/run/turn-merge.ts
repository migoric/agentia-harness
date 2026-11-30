/**
 * 多轮会话的读数合并 —— 只合并**工具**这一侧。
 *
 * 抽出来的理由有两个，都是实的：
 * ① `run/remote.ts` 顶到了 400 行守卫；这里是整段最好搬的（纯函数、无 IO、无凭证）。
 * ② 它守的是一条容易被静默违反的规则：**断言的判据是整段会话，不是最后一轮**。
 *    留在编排代码里时，它看着像「顺手 reduce 一下」，接手的人很容易为了少几行删掉 ——
 *    而删掉之后没人会看到报错，只会看到「它一次都没调工具」。
 */

import type { ToolInvocation } from '../evals/tool-events.js';
import type { RunOutcome } from './runner.js';

export interface MergedToolReadings {
  /** 缺席 = 任一轮没报（无从得知），不是「没调」 */
  readonly invocations?: readonly ToolInvocation[];
  readonly behavior?: { readonly toolCalls: number | undefined };
}

/**
 * 把各轮的工具读数并成一份。
 *
 * - **次数求和**：只取最后一轮会让「前几轮调了三次」凭空消失；
 * - **明细拼接 + 下标重排**：各轮的 `at` 都从 0 起，直接拼接得到 0,1,0,1，
 *   而 `at` 的契约是「只保顺序，不冒充时间戳」，重排才守得住；
 * - **任一轮没报就整段算没报**：半份明细比没有更危险 —— 缺的那几轮里调没调
 *   永远无从得知，而断言会拿这份残缺序列当真值去判。空的 `parts` 同理。
 */
export function mergeToolReadings(parts: readonly RunOutcome[]): MergedToolReadings {
  if (parts.length === 0) return {};
  const allInvocations = parts.every((p) => p.invocations !== undefined);
  const allToolCalls = parts.every((p) => p.behavior?.toolCalls !== undefined);
  return {
    ...(allInvocations
      ? {
          invocations: parts.flatMap((p) => p.invocations ?? []).map((v, i) => ({ ...v, at: i })),
        }
      : {}),
    ...(allToolCalls
      ? {
          behavior: {
            toolCalls: parts.reduce((sum, p) => sum + (p.behavior?.toolCalls ?? 0), 0),
          },
        }
      : {}),
  };
}
