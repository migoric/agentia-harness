/**
 * 受控的「加」通道 —— 结构优化的另一半。
 *
 * `tools` / `businessTools` 此前**只许减**。那条纪律是对的（凭空发明的名字会被装配期
 * 静默过滤，报告里只表现成「模型不会用」），但它把结构优化砍掉了一半：V-1 复现的
 * omission 场景里，正确修法就是「给 `access` 加上 `apply_grant`」，而当时只能去改
 * 主 agent 的正文 —— 等于用提示词给结构问题打补丁。
 *
 * 所以放开「加」，但**只准加已存在的**，并且四条同时成立才允许跑评测：
 *
 * | 条件 | 判据 | 在哪判 |
 * |---|---|---|
 * | 名字真的存在 | 现役技能 / 工具桩清单里有它 | 这里（`nameProblem`） |
 * | 这一改会换掉工具表 | 提案写了 `expect_menu_change: true` | `knobBlocked` |
 * | 加的是**真的在跑**的资产 | 它在本轮**失败**用例的轨迹里出现过 | 这里（`evidenceProblem`） |
 * | 菜单真的变了 | 候选装配签名 ≠ 基线 | `knobUnconfirmed`（跑完之后） |
 *
 * 前三条都在**跑评测之前**判：不满足时跑出来的报告证明不了任何事，而钱已经花了。
 *
 * 为什么「走过」是必要条件：一个本轮没被委派过的子 agent，给它加十个工具也不会改变
 * 这次失败。那不是「保守」，那是这件事的定义 —— 加能力的唯一理由是「它当时缺这个」。
 */

import type { Asset, AssetSet } from '../../assets/types.js';
import type { EvalReport } from '../../evals/types.js';

/**
 * 工程里**现成可用**的能力清单（不是某个资产已挂的那份）。
 *
 * 与 `toolkitOf` 的分工：那个回答「这个资产现在能调什么」，这个回答「还有什么存在」。
 * 加能力要的是后者，减能力要的是前者 —— 用同一份清单会让「加一个已经挂着的名字」
 * 看起来像合法改动。
 */
export interface CapabilityMenu {
  /** 现役技能（退役的不能加：加了装配也不会变） */
  readonly skills: readonly string[];
  readonly retiredSkills: readonly string[];
  /** 同一 `agents/` 目录下的其它 agent —— 它们靠 `subagents:` 挂，不走 `tools` */
  readonly agents: readonly string[];
  /** 工具桩（`tools/*.json`） */
  readonly businessTools: readonly string[];
}

export function menuOf(set: AssetSet): CapabilityMenu {
  return {
    skills: set.skills.filter((s) => !s.retired).map((s) => s.name),
    retiredSkills: set.skills.filter((s) => s.retired).map((s) => s.name),
    agents: set.agents.map((a) => a.name),
    businessTools: (set.stubs ?? []).map((s) => s.name),
  };
}

/**
 * 名字这一层：这个「当前没挂」的名字能不能加。
 *
 * 返回 `undefined` = 可以。判据只有一条 —— **工程里真的有它**。四条前置里的另外三条
 * 看的是这一轮的事实（提案声明、轨迹、签名），不属于「名字合法性」。
 */
export function nameProblem(key: string, name: string, menu: CapabilityMenu): string | undefined {
  if (key === 'tools') {
    if (menu.retiredSkills.includes(name)) {
      return (
        `${name} 已经退役（retired: true）—— 退役就是从工具表里消失，` +
        '把它加回去装配不会变，这一轮只会得到「改动没生效」'
      );
    }
    if (menu.skills.includes(name)) return undefined;
    if (menu.agents.includes(name)) {
      return (
        `${name} 是子 agent，委派关系写在 \`subagents:\` 里，不是 \`tools\` —— ` +
        '而 `subagents` 不在旋钮白名单内（加委派是人的决定，改一次 agents/*.md）'
      );
    }
    return (
      `工程里没有技能 "${name}"（现役：${listOf(menu.skills)}）—— ` +
      '只准加**已存在**的能力：装配期对 agent 的 `tools` 是静默过滤，' +
      '写错的名字在报告里只表现成「模型不会用这个能力」'
    );
  }
  if (menu.businessTools.includes(name)) return undefined;
  return (
    `工程里没有工具桩 "${name}"（tools/*.json 现有：${listOf(menu.businessTools)}）—— ` +
    '只准加**已存在**的能力：桩按名字解析，写错的名字只会变成一个不存在的工具'
  );
}

/**
 * 证据这一层：这个资产在本轮**失败**用例里真的走过吗。
 *
 * - agent：出现在某条失败用例的 `subagents`（被委派过）或 `routedTo`（它就是答题的那个）；
 * - skill：出现在某条失败用例的 `skills`（真的被调过）。
 *
 * 只看失败用例：通过的用例里走过它，说明它当时的装备已经够用 —— 给它加东西不会让
 * 这次失败变好。
 */
export function evidenceProblem(asset: Asset, baseline: EvalReport): string | undefined {
  const failed = baseline.cases.filter((c) => !c.passed);
  const hit =
    asset.kind === 'agent'
      ? failed.some((c) => c.routedTo === asset.name || c.subagents.includes(asset.name))
      : failed.some((c) => c.skills.includes(asset.name));
  if (hit) return undefined;
  return (
    `加能力之前，${asset.name} 得先在本轮**失败**用例的轨迹里真的走过 —— ` +
    '它这一轮只出现在通过的用例里（或根本没出现）。这条不满足时，加什么都不会改变' +
    '这次失败，跑一轮只是花钱'
  );
}

/**
 * 「加」的四条前置里、能在跑评测之前判的那三条（签名那一条在 `knobUnconfirmed`）。
 *
 * 集中在这里而不是散在 `knobs.ts`：`knobs.ts` 已经 300 多行（400 行守卫），
 * 而这一组判据与「名字从哪来」紧耦合 —— 拆开之后，改清单口径的人不会看到这几条。
 */
export function addBlocked(
  key: string,
  added: readonly string[],
  gate: {
    readonly asset: Asset;
    readonly baseline: EvalReport;
    readonly menu: CapabilityMenu | undefined;
  },
): string | undefined {
  // 没给清单 = 调用方不知道工程里有什么。此时一律拒：放行等于允许凭空发明
  if (gate.menu === undefined) {
    return (
      `不知道工程里有哪些能力（调用方没传 \`menuOf(assets)\`）—— ` + '加能力一律拒；这一轮只允许减'
    );
  }
  for (const name of added) {
    const why = nameProblem(key, name, gate.menu);
    if (why !== undefined) return why;
  }
  return evidenceProblem(gate.asset, gate.baseline);
}

/** 两个名字清单是不是同一套（顺序不算，重复不算） */
export function sameNameSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((n) => sb.has(n));
}

function listOf(names: readonly string[]): string {
  return names.length === 0 ? '（无）' : names.join(' / ');
}
