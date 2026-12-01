/**
 * Harness —— 资产模型。
 *
 * 「资产」= 决定 agent 行为、但**不是代码**的东西。首版两类：
 *
 * - `skill`：一个 Markdown 文件，正文就是子循环的 system prompt。模型看到的是它的
 *   `description`（作为工具描述），调用时把 `task` 交给这段正文驱动的一次受限子运行。
 * - `agent`：一个 Markdown 文件，正文是主 agent 的 system。`tools` 决定它能看到哪些能力。
 *
 * 两类资产都有**两个**能力面，各自独立声明（见 `businessTools`）：`tools` 是「技能与
 * 子 agent」这层能力，`businessTools` 是「业务工具（桩）」这层环境。合成一个字段会让
 * 「这个角色不该能退款」和「这个角色不该能委派给财务」变成同一句话，而它们该由不同的
 * 人审批。
 *
 * 判据（为什么这两类而不是更多）：RSI 首版只改**文本**，所以资产的边界就是「改了它
 * 行为会变、但不需要编译、也不需要跑测试」的那部分。要改 TS 就属 L2，不在首版范围。
 *
 * **名字空间是共享的**：技能与 agent 都会变成模型工具表里的一项，所以 `name` 必须在
 * 两类之间也唯一。分别唯一是不够的 —— 两个同名工具会让模型随机选，而这类错最难查
 * （评测结果会随采样抖动，看起来像「提示词不稳定」）。
 */
import type { ToolStubAsset } from './tool-stub.js';

export type AssetKind = 'skill' | 'agent';

export interface AssetBase {
  readonly name: string;
  /** 资产版本号（字符串，比较用相等不用大小） */
  readonly version: string;
  readonly description: string;
  /** md 正文 */
  readonly body: string;
  /** 正文 + frontmatter 全文件指纹 */
  readonly fingerprint: string;
  /** 源文件绝对路径（报错与提案定位都用它） */
  readonly path: string;
  readonly model: string | undefined;
  readonly tools: readonly string[];
  /**
   * frontmatter 里是否**写了** `tools`。
   *
   * 存在的理由只有一个：区分「没写」与「写了空数组」。技能侧不看它（不写 = 没有子
   * 工具）；agent 侧看它 —— 不写 = 挂**全部**技能（缺省应当是安全的：安静地少挂技能
   * 是最难查的一类故障），写了就是精确清单，`tools: []` 表示一个都不挂。
   */
  readonly toolsDeclared: boolean;
  /**
   * 这个资产能触达的**业务工具**（`tools/*.json` 里的桩名）。语义与 `tools` 同一套，
   * 但两者管的是不同的面：
   *
   * - 未声明 ⇒ 全部桩都挂（缺省必须安全：安静地少挂一个业务工具，症状是模型说
   *   「我没有这个能力」，而那句话在报告里长得像「模型不行」）；
   * - 声明了 ⇒ 精确清单，`[]` 表示这个角色一个业务工具都没有。
   *
   * 为什么必须有这一层（2026-12-01）：桩此前无条件挂到**每个** agent。后果不是「多给了
   * 一个工具」，而是**角色边界在评测里根本不存在** —— 入口 agent 手里有 `apply_grant`，
   * 它既不需要委派也不需要某个技能，于是「多 agent 结构」在优化里被自己抹平（0.7.2
   * 的 rsi-knobs 实测：采纳后 `agent:access` 的命中全部消失），而 `tools` 只许减的旋钮
   * 永远无活可干。
   *
   * 注意它**不**继承：子 agent 用自己声明的那份，不是父级的那份。继承会把「父级能看
   * 到全部」变成「子级被迫看到全部」，正好是这一层要禁止的事。
   */
  readonly businessTools: readonly string[];
  /** frontmatter 里是否**写了** `businessTools`（区分「没写」与「写了空数组」） */
  readonly businessToolsDeclared: boolean;
  readonly maxIterations: number | undefined;
  /**
   * 声明式策略字段的原始值（contextBudgetTokens / retryMaxAttempts）。
   * 由 buildApp 转成 agentia 策略对象；缺席 = 没写（用 agentia 缺省）。
   */
  readonly policyFields: Readonly<Record<string, string>>;
  /**
   * 已退役（frontmatter `retired: true`）：文件还在、正文原样，但**不进任何工具表**。
   * 消融提案采纳后由 harness 写入（见 rsi/ablate.ts），回滚删掉这一行。
   * 与「删文件」的差别：git diff 里一眼可见退役了什么，回滚零风险。
   */
  readonly retired: boolean;
  /**
   * 正文里「参考」段按需加载（frontmatter `references: on-demand`）—— 三阶段加载的第三层。
   * 开启后 `## 参考：xxx` 段不进子循环 system，只留一行索引，由 `load_reference` 工具按需取回
   * （见 run/references.ts）。缺省关：不改任何既有资产的行为。
   */
  readonly referencesOnDemand: boolean;
}

export interface SkillAsset extends AssetBase {
  readonly kind: 'skill';
}

export interface AgentAsset extends AssetBase {
  readonly kind: 'agent';
  readonly maxCostUsd: number | undefined;
  /**
   * 可委派的子 agent（同一 `agents/` 内的其它 agent 名）—— 每个变成一个 subagent 工具。
   *
   * 为什么是「名字」而不是内联正文：委派的意义是**独立上下文 + 独立评测**。内联会把
   * 两个 agent 的提示词焊死在一个文件里，RSI 改一个就动了另一个的基线。
   */
  readonly subagents: readonly string[];
}

export type Asset = SkillAsset | AgentAsset;

export interface AssetSet {
  readonly skills: readonly SkillAsset[];
  readonly agents: readonly AgentAsset[];
  /**
   * 工具桩（`tools/*.json`）。缺席 = 这个工程没有桩。
   *
   * 可选而不是必填：`AssetSet` 在几十处测试夹具里是手写的，把一个「绝大多数工程
   * 都没有」的集合加成必填，只会让每份夹具多一行噪音 —— 而漏写的后果（少挂几个
   * 工具）在有空桩时立刻表现为「agent 说它没有这个工具」，不会静默。
   *
   * 但它**进** `fingerprint`：桩的返回值与副作用就是被测对象的一部分，
   * 改一个退回码却保持报告可比，会让「同一个 agent 忽然退步」变成一个无从解释的现象。
   */
  readonly stubs?: readonly ToolStubAsset[] | undefined;
  /** 全体资产指纹（按 `kind:name` 排序后拼接再 hash）—— 一次 run 挂这一个就够归因 */
  readonly fingerprint: string;
  /**
   * 加载期发现的**不致命**、但会静默改变行为的配置问题。
   *
   * 两条来源：父级收窄了 `businessTools` 而委派出去的子 agent 没声明（子级拿全部）、
   * `tools` 里写着已退役的技能（装配期被丢掉，减它的 L2 提案也不会改变装配）。
   *
   * 为什么不是错误：两种写法都可能是**当前正确**的（消融采纳后 `tools` 里留着退役技能
   * 是既有语义），一刀切拒载会把合法工程挡在门外。但它们必须在人看得见的地方说一次 ——
   * 静默的权限放大与静默的空操作，是这个工程里最难查的两类故障。
   */
  readonly warnings?: readonly string[] | undefined;
}

/** lock/manifest 里的键：`skill:repo-triage` */
export function assetKey(a: { kind: AssetKind; name: string }): string {
  return `${a.kind}:${a.name}`;
}

export function findAsset(set: AssetSet, key: string): Asset | undefined {
  return [...set.skills, ...set.agents].find((a) => assetKey(a) === key);
}
