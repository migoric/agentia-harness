import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { HarnessError } from '../errors.js';
import { parseStub } from './stub-file.js';
import type { ToolStubAsset } from './stub-schema.js';

/**
 * 工具桩 —— 让被测 agent 有**真实的业务工具可调**，而不必接一个真后端。
 *
 * 为什么必须有这一层（而不是「让模型在提示词里装作调了工具」）：评测里 agent 的能力
 * 上限由工具表决定。没有业务工具时，几十个业务场景只能被测成「模型会不会说人话」，
 * 而「它有没有正确地把订单退掉」根本测不了 —— 那恰恰是业务 agent 的全部价值。
 *
 * 一个桩 = 三件事：**入参 schema**（模型看得见，决定它会不会调）、**返回值模板**
 * （从世界状态读，让下一步决策依赖真实数据）、**副作用**（写世界状态，供
 * `expect_effects` 断言）。三者缺一，桩就退化成「一个假工具」：
 *
 * - 缺 schema：模型不知道要传什么，会编参数；
 * - 缺返回值：第二条工具调用的入参无从依赖第一条的结果，多步流程测不出来；
 * - 缺副作用：只能断言「它说要退款了」，不能断言「订单真的退了」。
 *
 * 格式是 JSON 而不是 Markdown：它没有「正文」要写（价值全在结构里），而 md 的
 * frontmatter 那个 YAML 子集装不下嵌套的 schema。
 *
 * 本模块只负责**扫目录**（哪些文件算桩、重名怎么办）；单个文件怎么读、怎么校验在
 * `stub-file.ts`，桩的形状在 `stub-schema.ts`，运行期插值在 `stub-template.ts`。
 * 这三种变化原因以前挤在一个 370 行的文件里，加一个字段就要同时改四处。
 */

/**
 * 扫 `tools/` 目录。
 *
 * 与 `discoverAssets` 分开：那边扫的是 Markdown（能力资产），这边扫的是 JSON
 * （外部世界的替身）。混进同一个函数会让「资产指纹」把工具桩也算进去 —— 而
 * 「改了一句技能正文」与「换了一个工具返回值」对报告可比性的含义完全不同。
 */
export function discoverStubs(dir: string): ToolStubAsset[] {
  if (!existsSync(dir)) return [];
  const out: ToolStubAsset[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith('.')) continue;
    const full = join(dir, name);
    if (!statSync(full).isFile() || !name.endsWith('.json')) continue;
    out.push(parseStub(full));
  }
  const seen = new Set<string>();
  for (const s of out) {
    if (seen.has(s.name)) {
      throw new HarnessError('asset.invalid', `工具桩重名 "${s.name}"：${s.path}`);
    }
    seen.add(s.name);
  }
  return out;
}

// 既有调用点一直从本模块取这些名字（`run/stub-tool.ts` 取 interpolate、
// `tests/evals/timing.test.ts` 取 parseDurationMs）。拆分时保留出口，避免
// 「一次纯搬家」变成几十处 import 的改动 —— 那会把真正的行为改动埋在噪声里。
export { parseDurationMs } from './stub-file.js';
export type { NormalizeOp, StubEffect, StubSchema, ToolStubAsset } from './stub-schema.js';
export { STUB_KEYS } from './stub-schema.js';
export { interpolate, unresolvedWorldPath } from './stub-template.js';
