import type { AgentTool, JsonSchema } from '@migor/agentia';
import { HarnessError } from '../../errors.js';

/**
 * 三阶段加载的第三层 —— 技能正文里的「参考」段按需加载。
 *
 * 前两层已经天然存在：描述常驻（工具表里那一行），正文在调用时才进子循环 system。
 * 缺的是第三层：一份 300 行的技能里，往往只有 30 行是「怎么做」，其余是字段表、
 * 示例、规范原文 —— 它们现在**整份**进 system，每次调用都付一遍上下文。
 * Uber 2026-11 的数据：50 行宽表查询，装工具服务器的上下文约 140 万 token，走
 * 脚本网关约 900 token —— 差的就是「参考资料不在常驻里」。
 *
 * 约定（机械、可 grep）：
 * - frontmatter `references: on-demand` 开启（缺省关，既有资产行为不变）；
 * - 正文中每个二级标题 `## 参考：<名字>` 是一段参考，整段**不进 system**，只留一行索引：
 *   `- 参考「<名字>」：需要时调用 load_reference，name="<名字>"`；
 * - 子循环多一个工具 `load_reference({ name })`，返回该段原文。
 *
 * 为什么按标题切而不是另开文件：资产是 RSI 的改动单位（一份 md = 一个 before/after），
 * 参考段留在同一个文件里，RSI 改它、回滚它、算指纹都走同一条路；拆成附件会让
 * 「这份技能到底包含什么」在 fingerprint 之外。
 */

export const REFERENCE_TOOL = 'load_reference';

export interface ReferenceSection {
  readonly name: string;
  /** 段落原文（含标题行） */
  readonly content: string;
}

export interface SplitBody {
  /** 进子循环 system 的正文（参考段已替换成索引行） */
  readonly system: string;
  readonly references: readonly ReferenceSection[];
}

const REFERENCE_HEADING = /^## 参考[:：]\s*(.+?)\s*$/;
const ANY_HEADING = /^(#{1,2})\s/;

export function splitReferences(body: string): SplitBody {
  const lines = body.split('\n');
  const system: string[] = [];
  const references: ReferenceSection[] = [];
  const seen = new Set<string>();
  let current: { name: string; lines: string[] } | undefined;

  const flush = (): void => {
    if (current === undefined) return;
    references.push({ name: current.name, content: current.lines.join('\n').trimEnd() });
    current = undefined;
  };

  for (const line of lines) {
    // 收窄一步做完：`m[1]` 在不写非空断言时是 `string | undefined`，而「命中标题」
    // 与「拿到名字」本来就是同一件事 —— 合进一个 `if` 比在取值处挂 `!` 更接近语义
    const name = REFERENCE_HEADING.exec(line)?.[1];
    if (name !== undefined) {
      flush();
      if (seen.has(name)) {
        throw new HarnessError(
          'asset.invalid',
          `参考段重名「${name}」—— load_reference 按名字取，重名会让模型随机拿到一段`,
        );
      }
      seen.add(name);
      system.push(`- 参考「${name}」：需要时调用 ${REFERENCE_TOOL}，name="${name}"。`);
      current = { name, lines: [line] };
      continue;
    }
    if (current !== undefined && ANY_HEADING.test(line)) {
      // 参考段到下一个标题为止（二级或一级都算结束）
      flush();
    }
    (current === undefined ? system : current.lines).push(line);
  }
  flush();

  if (references.length === 0) return { system: body, references };
  // 参考段前面的空行收尾：段被抽走后 system 末尾可能留一串空行
  return { system: system.join('\n').trimEnd(), references };
}

const NAME_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    name: { type: 'string', description: '索引里的参考名（引号里的那个）。' },
  },
  required: ['name'],
  additionalProperties: false,
};

/** 参考段的索引（进工具描述 —— 模型据此决定要不要加载哪一段） */
export function referenceIndex(refs: readonly ReferenceSection[]): string {
  return refs.map((r) => `"${r.name}"`).join('、');
}

/** `load_reference` 工具：名字不在索引里就抛，不猜 */
export function referenceTool(refs: readonly ReferenceSection[]): AgentTool {
  const byName = new Map(refs.map((r) => [r.name, r.content]));
  return {
    name: REFERENCE_TOOL,
    description: `按需加载本技能的参考段落（正文里只有索引）。可用：${referenceIndex(refs)}。只在当前任务确实需要那段细节时调用。`,
    inputSchema: NAME_SCHEMA,
    run: async (input) => {
      const { name } = input as { name: string };
      const hit = byName.get(name);
      if (hit === undefined) {
        throw new HarnessError(
          'asset.invalid',
          `没有参考段「${name}」（可用：${referenceIndex(refs)}）`,
        );
      }
      return hit;
    },
  };
}
