import type { AgentTool } from '@migor/agentia';
import { interpolate, type ToolStubAsset } from '../../assets/tool-stub.js';
import { parseValue } from '../../util/kv.js';
import type { StubWorld } from './stub-world.js';

/**
 * 桩 → 一个普通工具。
 *
 * 刻意**不设 `capability`**：那个字段是给技能/子 agent 用的（它们会建 capability span，
 * 有自己的 token 账与迭代预算）。桩是一次纯函数调用，建 span 会让「这个能力的成本」
 * 变成桩的成本，而桩不花钱 —— 那种账目会让人误以为工具调用很贵。
 *
 * 执行顺序（**先写副作用、再算返回值**）是刻意的：真实业务里退款接口返回的就是
 * 退款后的状态，而桩的返回值模板经常要读刚写进去的那个字段
 * （`{{orders.{{args.orderId}}.status}}`）。反过来做会读到旧状态，于是模型下一步
 * 基于一个矛盾的世界做决策 —— 那类 bug 在真机上表现为「模型莫名其妙地重试」。
 */
export function buildStubTools(stubs: readonly ToolStubAsset[], world: StubWorld): AgentTool[] {
  return stubs.map((s) => ({
    name: s.name,
    description: s.description,
    inputSchema: s.inputSchema ?? {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    run: async (input) => {
      const args = (input ?? {}) as Readonly<Record<string, unknown>>;
      // 慢工具：真实时间等，因为被测的是「模型在等的时候干了什么」（重试、换方案、
      // 编一句「处理中」）。上限在加载期拦过，这里不再兜
      if (s.latencyMs > 0) await sleep(s.latencyMs);
      for (const e of s.effects) {
        if (e.kind === 'advance') {
          // 推进时钟不读模板：它是纯算术，而模板只能插值
          world.advance(e.ms);
          continue;
        }
        const path = interpolate(e.set, args, world, `${s.name}.effects.set`);
        const to = interpolate(e.to, args, world, `${s.name}.effects.to`);
        // 写进世界的是**字面量**（数字就是数字）：`stock=9` 与 `stock="9"` 在
        // `expect_effects` 里应当相等，但在「再读出来做运算」的桩里完全不同
        world.set(path, parseValue(to));
      }
      return interpolate(s.returns, args, world, `${s.name}.returns`);
    },
  }));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
