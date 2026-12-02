/**
 * 装配签名 —— 「这一轮模型看到的**整棵**能力树」的摘要。
 *
 * 与上游的 `tools.menuHash` 分工（两者都要，不能互相替代）：
 *
 * | | 覆盖 | 谁写 |
 * |---|---|---|
 * | `tools.menuHash` | **run 根**那一层的名字 + 规范 schema | agentia 写在 trace 上 |
 * | `assemblyHash` | 根 **加上每个子 agent、每个技能的** 技能 / 子 agent / 业务工具 | 本模块 |
 *
 * 为什么必须补这一层（2026-12-01，rsi-knobs 实测）：上游刻意只在 run 根记菜单
 * （子循环走 `runAgentScoped`，不开 run 根，免得把子菜单覆写到根上）。于是「给
 * 子 agent 减掉一个技能」这种改动**不会**改变根签名 —— 而 RSI 的 L2 门槛正是
 * 「声明菜单会变，签名却完全相同 ⇒ 拒」。结果是：结构改动落在委派层时，一轮
 * 正确的修复会被判成「工具表没变」，钱花了、结论是错的。
 *
 * 三条刻意的口径：
 *
 * 1. **只覆盖「菜单」，不覆盖正文**。技能正文、agent 正文都不进签名 —— 它们由
 *    `AssetSet.fingerprint` 负责。两个指纹各管一件事，混在一起会让「改了措辞」也
 *    显示成「菜单变了」，那时候没人分得清该看哪个。
 * 2. **桩只取名字 + 入参 schema**，不取返回值与副作用：模型能看到的只有这两样，
 *    改 `returns` 是改世界，不是改菜单。
 * 3. **路径进签名**（`triage>access>grant_step`）：同一个技能挂在两个 agent 下是
 *    两处装配，合起来算一个会让「从其中一个摘掉」看起来毫无变化。
 */

import type { ToolStubAsset } from '../../assets/tool-stub.js';
import type { AgentAsset, AssetSet } from '../../assets/types.js';
import { fingerprint } from '../../util/hash.js';
import { visibleStubs } from '../assembly/tools.js';

export interface AssemblyMenu {
  /** 给人读的紧凑树（`agent:name[孩子...]`），进报告与 CLI */
  readonly names: string;
  /** 比对用摘要（sha256 前 12 位） */
  readonly hash: string;
  /** 参与签名的条目数 —— 「签名变了」与「菜单塌成一片叶子」要能分开看 */
  readonly size: number;
}

/**
 * 从资产集合算装配签名。
 *
 * 规则与 `buildTools` 严格一致（那边是装配，这边是同一套规则的读法）：`tools`
 * 未声明 = 全部未退役技能、`businessTools` 未声明 = 全部桩、退役技能不进菜单、
 * 子 agent 的清单不继承父级。两处规则漂移的症状是「签名说变了、实际没变」，所以
 * 这里不复制实现，而是复制**规则**，并在 `tests/menu-tree.test.ts` 里对着
 * `buildTools` 的真实输出做交叉校验。
 */
export function assemblyMenu(set: AssetSet, root: AgentAsset): AssemblyMenu {
  const active = set.skills.filter((s) => !s.retired);
  const activeNames = new Set(active.map((s) => s.name));
  const allSkills = active.map((s) => s.name);
  const agentsByName = new Map(set.agents.map((a) => [a.name, a]));
  const skillsByName = new Map(set.skills.map((s) => [s.name, s]));
  const lines: string[] = [];
  const readable: string[] = [];
  const seen = new Set<string>();

  const skillsOf = (a: AgentAsset): readonly string[] =>
    (a.toolsDeclared ? a.tools : allSkills).filter((n) => activeNames.has(n));

  // 与装配共用同一条规则（`visibleStubs`）：签名说「变了」而装配没变，比不签还糟
  const businessOf = (a: AgentAsset): readonly ToolStubAsset[] => visibleStubs(a, set.stubs ?? []);

  const walkAgent = (a: AgentAsset, path: string): void => {
    // 环：`buildTools` 在装配期会抛，这里只是别在算签名时先堆栈溢出
    if (seen.has(a.name)) return;
    seen.add(a.name);
    const here = `${path}${a.name}`;
    const kids: string[] = [];
    for (const name of skillsOf(a)) {
      const skill = skillsByName.get(name);
      // 技能自己也能声明业务工具，生效范围是「agent 的范围 ∩ 自己的声明」——
      // 不进签名的后果：RSI 改技能的 businessTools 时，签名说没变，这一轮被拒
      const seenBySkill =
        skill === undefined
          ? []
          : visibleStubs(skill, businessOf(a))
              .map((s) => s.name)
              .sort();
      lines.push(`${here}>skill:${name}|${seenBySkill.join(',')}`);
      kids.push(name);
    }
    for (const stub of businessOf(a)) {
      lines.push(`${here}>tool:${stub.name}|${schemaOf(stub)}`);
      kids.push(stub.name);
    }
    for (const child of a.subagents) {
      const next = agentsByName.get(child);
      if (next === undefined) continue;
      kids.push(child);
      walkAgent(next, `${here}>`);
    }
    readable.push(`${here}[${kids.join(',')}]`);
  };

  walkAgent(root, '');
  // 子 agent 的展开顺序跟着声明走，但签名要「同一套菜单换个书写顺序也算同一个」——
  // 所以排序后再 hash；`names` 保留装配顺序（那是人读的部分）
  const sorted = [...lines].sort();
  return {
    names: readable.join(' '),
    hash: fingerprint(sorted.join('\n')),
    size: sorted.length,
  };
}

/** 桩在模型眼里就是「名字 + 入参 schema」，所以签名只取这两样（见文件头第 2 条） */
function schemaOf(stub: ToolStubAsset): string {
  if (stub.inputSchema === undefined) return '-';
  return stableJson(stub.inputSchema as unknown);
}

/** 键序无关的 JSON：`{a:1,b:2}` 与 `{b:2,a:1}` 是同一条菜单 */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
