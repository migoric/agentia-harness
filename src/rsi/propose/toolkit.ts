import type { Asset, AssetSet } from '../../assets/types.js';
import { visibleStubs } from '../../run/assembly/tools.js';

/**
 * 这个资产**实际**能用到的工具清单 —— 回灌给提案器的那一份事实。
 *
 * 存在的理由（2026-11-30 真机）：提案器把「没有的工具」写进了正文。它写的是
 * `draft_report`、漏了 `lookup_invoice` —— 读起来像一次合理的改写，跑起来必然失败，
 * 而失败原因（「该调的工具没调」）看起来像是它没理解任务。真实原因是它**不知道**
 * 工具表里有什么：`PROPOSER_SYSTEM` 只说了「不许假设有新工具」，从不告诉它有哪些。
 *
 * 只读资产，不碰磁盘、不解析 schema：提案需要的是「名字边界」，不是「怎么调」。
 * 参数形状由工具自己的 description 决定，写进提示词只会撑大上下文。
 */
export interface Toolkit {
  readonly names: readonly string[];
  /** 这份清单从哪来 —— 模型据此判断「边界是事实，不是建议」 */
  readonly source: string;
}

export function toolkitOf(assets: AssetSet, asset: Asset): Toolkit {
  const liveSkills = assets.skills.filter((s) => !s.retired).map((s) => s.name);
  // 业务工具按资产自己的 `businessTools` 收窄（与装配共用 `visibleStubs`）。
  // 收窄这件事必须回灌：不回灌的话，提案器会以为自己能调一个已经不在表里的工具，
  // 写出的「修法」在验证时必然失败 —— 而报告只会说它没做到。
  //
  // 技能这一侧有个已知近似：技能在运行时继承**调用它的 agent** 的范围，这里只拿
  // 到技能自己的声明。技能收窄方向是安全的（只会少报，不会多报）。
  const stubs = visibleStubs(asset, assets.stubs ?? []).map((s) => s.name);

  if (asset.kind === 'agent') {
    // 未声明 tools = 挂全部技能。这不是我们猜的，是 `run/tools.ts` 的既定语义：
    // 安静地少挂能力是最难查的故障，所以缺省是「全给」
    const declared = asset.toolsDeclared ? asset.tools : liveSkills;
    return {
      names: unique([
        ...declared.filter((n) => liveSkills.includes(n)),
        ...asset.subagents,
        ...stubs,
      ]),
      source: asset.toolsDeclared
        ? 'agent frontmatter 的 tools 清单（外加 subagents 与工具桩）'
        : 'agent 没写 tools ⇒ 挂全部技能（外加 subagents 与工具桩）',
    };
  }

  // 技能的 tools 管的是「这个技能能委派给谁」（子循环），桩不受它约束
  const delegate = asset.tools.filter((n) => liveSkills.includes(n));
  return {
    names: unique([...delegate, ...stubs, ...(asset.referencesOnDemand ? ['load_reference'] : [])]),
    source:
      delegate.length > 0
        ? '技能 frontmatter 的 tools（可委派的子技能）+ 环境工具桩'
        : '环境工具桩（这个技能没有可委派的子技能）',
  };
}

function unique(names: readonly string[]): string[] {
  return [...new Set(names)];
}
