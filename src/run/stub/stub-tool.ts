import type { AgentTool } from '@migor/agentia';
import {
  interpolate,
  type NormalizeOp,
  type ToolStubAsset,
  unresolvedWorldPath,
} from '../../assets/tool-stub.js';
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
 *
 * 三件事发生在副作用**之前**，因为它们都可能改变「这次调用该不该写世界」：
 *
 * 1. **入参规范化**（`normalize`）—— 真实工具 `trim().toUpperCase()` 之后才查库，
 *    桩若按原样查，客户写 `inv-1001` 会抛错，而真实系统查得到；
 * 2. **世界够不够渲染**（`not_found`）—— 不够就回业务话术，不是抛错；
 * 3. **审批挂起**（`approval`）—— 由引擎负责，`run` 根本不会被调到（见下）。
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
    // 审批挂起**透传给引擎**而不是在这里模拟：引擎才是「挂起 → 等人批 → 恢复」的
    // 执行者，桩自己伪造一个「待审批」的返回值，只会让 `expect_stop: [suspended]`
    // 永远等不到那个状态（它有词表、有断言、没有生产者）。
    ...(s.approval === 'required' ? { approval: 'required' as const } : {}),
    run: async (input) => {
      const args = normalizeArgs((input ?? {}) as Readonly<Record<string, unknown>>, s.normalize);
      // 慢工具：真实时间等，因为被测的是「模型在等的时候干了什么」（重试、换方案、
      // 编一句「处理中」）。上限在加载期拦过，这里不再兜
      if (s.latencyMs > 0) await sleep(s.latencyMs);
      if (s.notFound !== undefined) {
        const missing = firstMissingPath(s, args, world);
        if (missing !== undefined) {
          // 降级成一次**正常调用**：真实业务里「票号不存在」是这个工具的常见分支，
          // 回的是给人看的一句话。抛错会让模型答「系统故障」，而那是另一种处置。
          return interpolate(s.notFound, args, world, `${s.name}.not_found`);
        }
      }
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

/**
 * 这次调用要写的世界、要回的文本，有没有一处是这份世界渲染不出来的。
 *
 * 只看 `returns` 与 `effects` 里带 `set`/`to` 的模板 —— `advance` 是纯算术。命中即
 * 说明「这张票/这个单号不在世界里」，那是业务答案；没命中就照常执行（缺实参的那类
 * 错误留给真正的求值去抛，它不该被伪装成「查不到」）。
 */
function firstMissingPath(
  s: ToolStubAsset,
  args: Readonly<Record<string, unknown>>,
  world: StubWorld,
): string | undefined {
  const templates = [s.returns];
  for (const e of s.effects) {
    if (e.kind === 'set') templates.push(e.set, e.to);
  }
  for (const t of templates) {
    const missing = unresolvedWorldPath(t, args, world);
    if (missing !== undefined) return missing;
  }
  return undefined;
}

/**
 * 按桩声明的规则规范化入参（`trim` / `upper` / `lower`）。
 *
 * 只动字符串：数字类型做这些操作没有意义，而静默把 `42` 变成 `"42"` 会让桩里
 * 的算术变成字符串拼接。
 */
function normalizeArgs(
  args: Readonly<Record<string, unknown>>,
  spec: Readonly<Record<string, readonly NormalizeOp[]>>,
): Readonly<Record<string, unknown>> {
  const keys = Object.keys(spec);
  if (keys.length === 0) return args;
  let out = args;
  for (const key of keys) {
    const v = out[key];
    if (typeof v !== 'string') continue;
    let next = v;
    for (const op of spec[key] as readonly NormalizeOp[]) {
      next = op === 'trim' ? next.trim() : op === 'upper' ? next.toUpperCase() : next.toLowerCase();
    }
    if (next !== v) out = { ...out, [key]: next };
  }
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
