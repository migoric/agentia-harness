import type { GateResult } from '../evals/gate/gate.js';
import type { StruggleSummary } from '../evals/run/struggle.js';
import type { EvalReport } from '../evals/types.js';
import type { CodeJournal } from './code/types.js';
import type { ChangeManifest } from './record/change-manifest.js';
import type { AttributionGain } from './verify/attribution.js';

// CycleReport 在 cycle-report.ts（同一先例：400 行守卫 + 它是全仓注释密度最高的类型）
export type { CycleReport, ParetoPoint, SearchFacts } from './cycle/cycle-report.js';
// 定义搬到 change-manifest.ts（断类型级环 + 给本文件腾行数）；这里 re-export 保持导入面不变
export type { ChangeManifest };

/**
 * Harness —— RSI 的数据模型。
 *
 * 五步：采集（collect）→ 归因（attribute）→ 提案（propose）→ 验证（verify）→
 * 采纳/回滚（accept/revert）。每一步都有一个**显式的数据结构**，因为 RSI 最怕的
 * 是「不可审计」：调了 20 轮之后没人知道第 7 轮凭什么采纳了那条改动。
 *
 * 所有中间产物都落 `.workspace/rsi/`（journal + proposals），任何一轮都能重放。
 */
export type FailureKind =
  /** 正常收尾但结果不对 */
  | 'wrong_answer'
  /**
   * **该做没做**：正常收尾、话也说得像那么回事，但世界没变（`expect_effects` 没成立）。
   *
   * 与 `wrong_answer` 分开是因为修法完全不同：答错是「结论写坏了」，该改说这句话的
   * 那份提示词的**措辞**；而该做没做是**决策缺失** —— 模型判断「该不该退」时没有
   * 任何指令告诉它「退款必须由工具落地，不能在回答里承诺」。后者只能在**有决策权的
   * 那个 agent**的提示词里补，改走过的技能没用（技能只被咨询过，没有执行权）。
   *
   * 真机依据（2026-11-30）：b02 说了「已为你办理」而 `invoices.INV-1002.status` 仍是
   * `unpaid`，归因把它判成 `unknown`，于是它连提案候选都没进。
   */
  | 'omission'
  /**
   * **委派了但空手**：子 agent 一次工具都没调就交回了结果。
   *
   * 与 `omission` 分开是因为修法不同：该做没做要改**决策者**的提示词，而空手是
   * **结构**问题 —— 那个子 agent 根本没挂到工具（0.8.0 的事故形状），改提示词只会
   * 让它更努力地空手。候选表因此指向那个子 agent 自己的提示词与工具表。
   *
   * 判据是机械的：`emptyDelegations > 0` 且 `emptyDelegations >= delegations`
   * （至少「所有委派都空手」这一条成立时才算，部分空手留在过程读数里）。
   */
  | 'empty_handed'
  /**
   * **该委派没委派**：用例声明了 `route`（期望派给某个 agent），但这一轮一次委派都没有，
   * 请求被主 agent 自己接了。
   *
   * 与 `omission` 分开是因为修法不同：该做没做是「缺一句指令」，而这里缺的是**分工** ——
   * 主 agent 把本该转出去的事自己扛了，于是它既没有那个子 agent 的工具，也没有它的
   * 领域提示词。候选表指向**期望的那个子 agent**（它的 description 决定了派单器认不认得出
   * 这件事该找它），而不是主 system。
   *
   * 判据要求 `expectRoute` 有值：没声明期望的工程「没委派」是合法形状，不能当故障。
   */
  | 'not_delegated'
  /**
   * **委派给了错的**：有委派，但落到的 agent 与用例声明的 `route` 不一致。
   *
   * 与 `not_delegated` 分开是因为证据不同（一个是 `delegations === 0`，一个是
   * `routedTo !== expectRoute`），修法也不同：这里派单器已经认出了「该转出去」，
   * 只是选错了对象 —— 该改的是候选那几个 agent 的 `description`（边界没写清），
   * 而前者要补的是「有这么一件事该转」。
   */
  | 'wrong_target'
  /** 该调的工具没调，或顺序错 */
  | 'tool_misuse'
  /** 工具抛错 */
  | 'tool_error'
  /** 循环失控 / 超步数 */
  | 'loop'
  /** 超 token 预算 */
  | 'budget'
  /** 上下文撑爆：峰值上下文远超输出、或反复压缩（修法是管上下文，不是改结论措辞） */
  | 'context_overflow'
  /** 非正常收尾（max_tokens / aborted 等） */
  | 'stop_abnormal'
  /**
   * **工程故障**：这次运行没跑成 —— `stopReason ∈ {error, threw, timeout}`
   * （判据在 `evals/run/broken.ts`，与回归门排除崩掉的采样是同一把尺子）。
   *
   * 单独一类，因为它的正确处置**不在资产里**：端点 401、容器超时、连接被拒，
   * 改哪一句提示词都不会好。此前它与 `wrong_answer` 同属 `repairRank 0`，
   * 于是「工具抛错」会拿到一条指向某个无辜技能的改写提案，花一整轮评测钱证明
   * 「还是不行」—— 而那一轮真正的产出应该是「去查端点」。
   *
   * 它**不产生提案**（`loop.ts` 把它从提案池里摘出去）、**没有候选资产**
   * （`targetsOf` 返回空表）、并且**排在同一轮所有模式之后**。但它照样落盘进
   * `CycleReport.engineering`：一条被修好的路径与一条被静音的错误只差一个字段 ——
   * 失败从记录里消失，等于没人知道它发生过。
   *
   * 与 `tool_error` 的区别：那个说的是「工具抛错」（可能是工具实现或参数的错，
   * 修法仍落在资产上），这个说的是「**这次运行本身**没跑成」。前者可以改提示词
   * 让它换个参数，后者连一次结果都没有。
   */
  | 'engineering'
  /**
   * 过程挣扎：断言**过了**，但 trace 里有「连错才成功 / 压缩后重读 / 重复调用」。
   * 不是失败，是浪费 —— 采集自 agentia `struggleSignals`，修法是让调用更果断。
   */
  | 'struggle'
  | 'unknown';

/** 外部提案校验用的枚举清单 —— 与上面的类型同源，避免两处各写一份而漂移 */
export const FAILURE_KINDS = [
  'wrong_answer',
  'omission',
  'empty_handed',
  'not_delegated',
  'wrong_target',
  'tool_misuse',
  'tool_error',
  'loop',
  'budget',
  'context_overflow',
  'stop_abnormal',
  'engineering',
  'struggle',
  'unknown',
] as const satisfies readonly FailureKind[];

/** 一条失败样本：来自某个 eval case 的一次真实运行 */
export interface FailureSample {
  readonly case: string;
  readonly failures: readonly string[];
  readonly stopReason: string;
  readonly tokens: number;
  readonly iterations: number;
  /** 行为摘要（agentia `runSummary`）+ iterations = 归因四维。缺席=没 trace；0=确认 0 次；peak=undefined=没报 usage */
  readonly peakContextTokens?: number | undefined;
  readonly compactions?: number | undefined;
  readonly toolCalls?: number | undefined;
  /** 挣扎信号；缺席 = 无 trace / 老报告。kind=struggle 的样本一定有 */
  readonly struggle?: StruggleSummary | undefined;
  readonly excerpt: string;
  /**
   * 这次运行的 traceId（有 `--keep-traces` 时才有）。
   * 它是「证据」与「这次失败」之间的硬连接：manifest 引用它，evidence 语料按它找原始 trace。
   */
  readonly traceId?: string | undefined;
  /** 这条用例实际走过的技能 —— 归因据此判断「该改哪个文件」 */
  readonly skills: readonly string[];
  readonly subagents: readonly string[];
  /** 委派读数（见 `CaseResult`）；缺席 = 没 trace / 老报告 —— 不是「没委派」 */
  readonly delegations?: number | undefined;
  readonly emptyDelegations?: number | undefined;
  readonly emptyHanded?: readonly string[] | undefined;
  /**
   * 用例声明的期望路由（`CaseResult.expectRoute` 透传）。
   *
   * `not_delegated` / `wrong_target` 的唯一判据来源：没有它，「没委派」与「派错人」
   * 都无法与「这个工程本来就不分工」区分。缺席 = 这条不是意图层用例。
   */
  readonly expectRoute?: string | undefined;
  /**
   * 实际回答了这条用例的 agent（`CaseResult.routedTo`）。
   *
   * 它是「主 system 是哪一份」的唯一运行期证据：多 agent 工程里 `assets.agents[0]`
   * 经常不是答题的那个，改到别人头上等于白花一轮验证。可选是因为老报告没有这个
   * 字段（也有工程只跑单 agent，那时它与配置项同值）。
   */
  readonly routedTo?: string | undefined;
}

/**
 * 「这个失败模式该改哪个资产」的候选，按走过它的用例数降序。
 *
 * 这是把「提案改谁」从猜测变成数据的那一步：此前只能改第一个 agent，因为报告里
 * 没有「哪条用例走了哪个技能」的映射。现在有了，提案就不该再猜。
 */
export interface TargetHint {
  /** `skill:name` / `agent:name` */
  readonly target: string;
  /** 有哪些失败用例走过它 */
  readonly cases: readonly string[];
}

/** 聚类后的失败模式 —— 提案的输入单位 */
export interface FailureMode {
  /** 稳定 id：`<kind>:<signature 的短指纹>` */
  readonly id: string;
  readonly kind: FailureKind;
  /** 归一化后的失败描述（同类失败的共同形态） */
  readonly signature: string;
  readonly count: number;
  readonly cases: readonly string[];
  readonly samples: readonly FailureSample[];
  /**
   * 该改的资产候选（**不含主 agent**）：空 = 没有技能或子 agent 被调用过。
   * 主 agent 由 `targets.ts` 追加在候选表末尾（`omission` 时是**最前**），见那里的顺序说明。
   */
  readonly targets: readonly TargetHint[];
}

/**
 * 一条「试过但没成立」的教训 —— 提案器的输入。
 *
 * 从 `LedgerEntry` 映射过来而不是直接传账本：提案器只需要「改哪儿、当时预测什么、
 * 为什么没成」三件事，把整条账本（含 evidence / holdout 细节）塞进提示词只会挤占
 * 真正有用的失败证据。更重要的是解耦：propose 不该依赖 ledger（后者要读 cycle 目录）。
 */
export interface LessonEntry {
  readonly proposalId: string;
  /** `skill:x` / `agent:y` */
  readonly target: string;
  readonly prediction: string | undefined;
  /** 当时被否掉的原因（门结论 / 留出集结论） */
  readonly reason: string | undefined;
  /**
   * 那次改动本身（`- 旧 / + 新`，`…` 表示跳过未变的行）。空串 = 正文没变（只拧了旋钮）。
   *
   * 为什么必须给：只写「改 skill:x，被门拒」，模型只知道方向不对，**不知道上次具体
   * 写了什么**，于是下一轮换个措辞再写一遍同一句话。真机上的形状是：留出集连续两次
   * 拒掉同一族提案，两次的正文只差几个连接词 —— 每一次都烧掉一整批留出集。
   *
   * 为什么给片段而不是整份 after：整份正文会诱导它做「在旧稿上微调」，而那是最容易
   * 过拟合的改法。片段说的是「改了哪里、改成了什么」，与「这份正文现在长什么样」无关 ——
   * 与 successes 那段同一个口径（`changeHunks`）。
   */
  readonly diff?: string | undefined;
  /** `not_realized` = 验过没兑现；`reverted` = 采纳后又被回滚 */
  readonly outcome: 'not_realized' | 'reverted';
}

/**
 * 一次资产改写：正文 + 可选的白名单 frontmatter 覆盖（见 settings.ts）。
 * 非白名单字段由 harness 维护，提案里出现即整份拒。
 */
export interface AssetPatch {
  /** `skill:repo-triage` 或 `agent:triage` */
  readonly target: string;
  readonly before: string;
  readonly after: string;
  /** 白名单字段的新值（已校验）；缺席 = 不改 frontmatter */
  readonly settings?: Readonly<Record<string, string>> | undefined;
  /**
   * 消融：**退役**这份技能（frontmatter 写 `retired: true`，正文原样保留）。
   * 退役后它不再出现在任何工具表里；回滚即恢复。只对 skill 合法。
   */
  readonly ablate?: true | undefined;
}

/**
 * 「把候选搬到被测环境」的钩子。本地是恒等（资产在内存里就直接跑）；
 * 远程要写盘 + 重载，返回的 `restore` 必须被调用（含异常路径）。
 */
export type StageHook = (args: {
  proposal: Proposal;
  patched: AssetSet;
}) => Promise<() => Promise<void>>;

import type { AssetSet } from '../assets/types.js';

export interface Proposal {
  /** `p-<时间戳>-<序号>`，人可读、可排序 */
  readonly id: string;
  readonly modeId: string;
  /** 失败类型；`ablate` = 消融提案（不是失败，是「整份退役会不会更好」的对照实验） */
  readonly kind: FailureKind | 'ablate';
  readonly rationale: string;
  readonly patch: AssetPatch;
  /**
   * 变更前写下的依据 / 假设 / 预测 / 风险。缺席 = 外部提案没带（LLM 提案一定有），
   * 读取侧不得把它当成「有预测」—— 没有就是没有，审计记录要如实。
   */
  readonly manifest?: ChangeManifest | undefined;
  /**
   * 提案自己声明「这一改会换掉工具表」。
   *
   * 只对改了 `tools` 的提案有意义，也是 L2 的**前置条件**：菜单签名变了以后，
   * 两份报告的 `menuHashes` 不再相等 —— 没有这句声明，读报告的人无法区分
   * 「改动没生效」与「改动生效了、但结果不可比」。声明了就必须真的变，跑完会核。
   */
  readonly expectMenuChange?: true | undefined;
  /** L1 = 只改文本资产（含 frontmatter 旋钮）。L2（改代码）走独立通道 */
  readonly layer: 'L1';
}

/** 留出集验证结果：候选在 train 上胜出之后才做，不参与候选排序 */
export interface HoldoutResult {
  readonly baseline: EvalReport;
  readonly candidate: EvalReport;
  readonly gate: GateResult;
  /**
   * 早停：这条用例的结论已经定了，剩下的留出用例没跑。
   *
   * 缺席 = 整批跑完了（包括并发下「后几条已经派出去」那种情况 —— 那时结论也定了，
   * 但报告里不该声称提前收工，因为钱已经花了）。
   */
  readonly stoppedEarly?: string | undefined;
}

export interface VerifyOutcome {
  readonly proposal: Proposal;
  /** train 视图（没有留出集时就是完整报告） */
  readonly baseline: EvalReport;
  /** train 视图下的候选 */
  readonly candidate: EvalReport;
  readonly gate: GateResult;
  /** 留出集最终验证；没有配置 holdout 用例时为 undefined */
  readonly holdout?: HoldoutResult | undefined;
  /**
   * 这一条**走到了留出集那一步，却没有拿到判定**的原因（批次用完 / 预算不够 / 验证崩了）。
   *
   * 与 `holdout` 缺席的两义分开记：缺席 + 本字段缺席 = 这个工程没配留出集（门的结论
   * 就是最终结论）；缺席 + 本字段有值 = **没验过**。两者在「能不能搬用结论」上方向相反
   * —— 后者搬用会把一次没验过的提案记成已知答案（`prior-attempts.ts`）。
   *
   * 存原话而不是枚举：那句话本来就要进 `rejected[].reason` 给人看，多存一份枚举等于
   * 同一件事两处维护，而对判据来说「有没有这个字段」才是全部信息。
   */
  readonly holdoutSkipped?: string | undefined;
  /**
   * 可归因率的读数（见 `verify/attribution.ts`）—— 只在这一轮**基线存在失败用例**时给。
   *
   * 它是唯一一条「不修好任何用例也算收益」的采纳依据，所以必须随记录落盘：三个月后
   * 回看一条「无变化」的采纳，只看 journal 的理由无法判断当时的依据是什么，而这条
   * 读数会把「哪些失败由定位不到变成定位到」原样留下。
   *
   * 缺席 = 那一轮没有失败用例（没什么可归因的），不是「没算」。
   */
  readonly attribution?: AttributionGain | undefined;
}

export type ProposalStatus = 'accepted' | 'rejected';

/** 采纳记录 —— journal 的一行，回滚就读它 */
export interface JournalEntry {
  readonly at: number;
  readonly proposalId: string;
  readonly status: ProposalStatus;
  readonly target: string;
  readonly before: string;
  readonly after: string;
  /** 白名单 frontmatter：采纳后新值 / 采纳前原值（回滚据此恢复）。缺席=没有策略改动 */
  readonly settings?: Readonly<Record<string, string>> | undefined;
  readonly settingsBefore?: Readonly<Record<string, string>> | undefined;
  /** 这条是消融采纳（资产被退役）；回滚据此删掉 `retired` 行 */
  readonly ablated?: true | undefined;
  readonly reason: string;
  /** 当初写下的预测与依据，随采纳一起进审计线索 */
  readonly manifest?: ChangeManifest | undefined;
  /** 采纳前后的资产指纹（回滚时校验：中间被手改过就不许自动回退） */
  readonly assetsBefore: string;
  readonly assetsAfter: string;
  /** `asset`=文本补丁(L1) / `code`=代码补丁(L2)；可选只为兼容老记录，读取侧补成 asset */
  readonly kind?: 'asset' | 'code';
  /** 这条记录是回滚产生的（复用原 proposalId，但语义不是「又被拒了一次提案」） */
  readonly reverted?: boolean | undefined;
  /** `kind === 'code'` 时才有：补丁本身与逐文件指纹 */
  readonly code?: CodeJournal;
}

/**
 * 预算闸 —— 一轮 RSI 最多花多少钱（一轮要跑两遍以上评测，真模型上最贵的一步）。
 * `spentUsd` 只累加已知成本；成本读不出时美元闸不生效，由 token 闸接管或按 `blind`
 * 停下（见 `stoppedBy`）—— 不能让「设了 max-cost」看起来有保护却一分没拦。
 */
export interface CycleBudget {
  /** 美元上限；只设了 token 上限时缺席（旧记录一定有它） */
  readonly limitUsd?: number | undefined;
  /** token 上限（`--max-tokens`）；不设时缺席 */
  readonly limitTokens?: number | undefined;
  readonly spentUsd: number;
  /** 用了多少 token；旧记录没有这个字段（按 0 读） */
  readonly spentTokens?: number | undefined;
  /** true = 这一轮结束时预算已经用完（提前收工，或者跑完才发现超了）—— 调用方据此决定还开不开下一轮 */
  readonly stopped: boolean;
  /**
   * 为什么停。缺省（旧记录）时按 `stopped` 理解成美元闸。
   *
   * `blind` 是**配置错误**而不是「钱花完了」：模型没定价、又没有 token 兜底，
   * 美元闸读不出数。两者的下一步完全不同（一个是加预算，一个是补 pricing 或
   * 加 `--max-tokens`），所以必须分得开。
   */
  readonly stoppedBy?: 'usd' | 'tokens' | 'blind' | undefined;
  /** 设了美元上限但成本读数不可信（此时靠 token 闸兜底，或者已按 `blind` 停下） */
  readonly usdBlind?: boolean | undefined;
}
