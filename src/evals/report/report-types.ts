/**
 * 报告侧类型 —— 一轮跑分的形状（`EvalReport`），以及它里面的三个零件。
 *
 * 与 `types.ts` 分开是**行数上限逼出来的**，但切开之后内聚反而更清楚：那边定义
 * 「一条用例长什么样」（`EvalCase` / `CaseResult`，跟着用例集的演化走），这里定义
 * 「一轮跑分长什么样」（跟着报告格式与跨轮比较的演化走）。两者改动的时机不同。
 *
 * 导入面不变：`types.ts` 把这里的东西原样 re-export，调用方继续从 `./types.js` 取。
 */

import type { CaseResult } from '../types.js';

/**
 * 一份报告为什么**没跑完**。
 *
 * 两种原因对结论的影响完全相反，所以在报告里必须分开：
 * - `budget`：钱花完了。这份报告不是完整样本，`gate` 判 `incomplete`，
 *   下一步是「加预算重跑」；
 * - `decided`：判定已经定了（留出集首条用例塌到 0/N）。剩下的用例不会改变结论，
 *   继续跑只是花钱确认一件已经知道的事。`gate` 按交集比，不判 `incomplete`。
 *
 * 压成一个「skipped: N」的代价是：留出集的提前收工会被读成「预算不够」，
 * 于是人会去加预算、重跑一遍，然后得到同一个结论。
 */
export type SkipReason = 'budget' | 'decided';

/**
 * 某个资产在一轮评测里被用到的统计。
 *
 * 存在理由：`EvalReport` 若只记「哪条用例挂了」，提案只能猜该改哪个文件（改错文件
 * 比不改更糟 —— 评测还可能碰巧通过）。带上命中统计之后，「这条失败该改 `skill:x`」
 * 是**数据**，不是猜测。
 */
export interface AssetHit {
  /** `skill:name` / `agent:name` */
  readonly target: string;
  /** 出现在多少条用例里 */
  readonly cases: readonly string[];
}

/**
 * 判官的校准事实 —— 「这一轮里，判官凭什么被允许参与判定」。
 *
 * 必须随报告落盘：`judge` 失败的用例会让通过率掉下来，而读者无法从别处判断
 * 「那是判官看错了」还是「agent 真的退步了」。带上样本数与一致率，这个判断才有依据。
 */
export interface JudgeCalibrationInfo {
  /** 判官用的模型（可能与被测模型不同） */
  readonly model: string;
  /** 校准样本条数 */
  readonly entries: number;
  /** 与人工标签的一致率（0~1） */
  readonly agreement: number;
  /** 参与校准的清单（相对 `evals/` 的路径，排序去重） */
  readonly rubrics: readonly string[];
}

/**
 * 跑分的环境事实 —— 两份报告「能不能比」全靠这几个字段。
 *
 * 为什么必须有：报告的用途是「改完再跑一次，看有没有变好」，而**可比**是个需要
 * 证据的判断，不是默认成立。此前报告只记 `assetFingerprint` 与 `agent`，于是
 * 「换了模型」「加了一条用例」「升级了 harness」三种情况下，通过率的变化会被
 * 一律读成 agent 的进退步 —— 归因错的那一类结论，比没有结论更贵。
 *
 * 全部可选：老报告（本字段引入前生成的）照样能加载，判不出可比性时门会如实说
 * 「不知道」，而不是假装知道。
 */
export interface ReportEnv {
  /** 实际生效的模型名（`effectiveModel` 的结果，不是配置原文） */
  readonly model?: string | undefined;
  /** 生成报告的 harness 版本 */
  readonly harnessVersion?: string | undefined;
  /** 完成时刻（ISO 8601） */
  readonly finishedAt?: string | undefined;
  /** 用例集指纹（见 `caseSetFingerprint`） */
  readonly caseFingerprint?: string | undefined;
  /** 判官校准事实（只有 `judge_gate` 用例存在时才有） */
  readonly judgeCalibration?: JudgeCalibrationInfo | undefined;
  /**
   * 这一轮的路由读数**是否可观测**（H-2）。
   *
   * 本地 runner 的路由是恒等的（`--agent` 定谁就每条都派给谁），所以本地跑出来的
   * `routeAccuracy` 是一个与 `description` 无关的常数 —— 它「能算出一个数」并不等于
   * 「测到了东西」。远程服务（意图层派单）才是真的可观测。
   *
   * 缺席 = 老报告 / 不知道。这个字段只用来**拒绝**（`--knobs l1` 的前提），
   * 不参与任何通过率判据。
   */
  readonly routeObservable?: boolean | undefined;
  /**
   * 因为**提前收工**而没跑的用例数（`rsi --max-cost` 的中断点 / 留出集判拒）。
   *
   * 为什么它必须是报告里的一个数，而不是日志里的一句话：一份只跑了一半的报告，
   * 通过率与 `total` 都还是「看起来很正常」的数字。只有这个字段能告诉读报告的人
   * 「这份报告的样本量不是你要的那个」。`skipReason` 说清是哪一种收工。
   */
  readonly skipped?: number | undefined;
  /** `skipped` 的原因；缺席时按 `budget` 读（老报告只有这一种收工） */
  readonly skipReason?: SkipReason | undefined;
}

/**
 * 一个业务域的读数。
 *
 * 与 `AssetHit` 分开：那个按**资产**聚合（回答「改哪个文件」），这个按**业务域**
 * 聚合（回答「哪块能力在退步」）。同一批用例在两个维度上分组结果完全不同，
 * 混成一个结构会让两边的读法互相污染。
 */
export interface SliceResult {
  /** 域标签（用例 frontmatter `tags` 里的一个值） */
  readonly tag: string;
  /** 这个域有多少条用例 */
  readonly total: number;
  readonly passed: number;
  /** 用例级比值（`passed / total`）。刻意不用样本级微平均：分片要回答的是
   *  「这个域有几条用例不行」，而 `--repeat` 的采样权重会把它变成「哪条贵」 */
  readonly passRate: number;
}

/**
 * 一条路由的读数（`expect_route` 相同的用例聚成一组）。
 *
 * 全局 `routeAccuracy` 只说「有没有变差」，这一条说「谁被抢了」—— 描述改动最常见的
 * 坏形状是流量转移，而转移在总数上只掉一两个点，看起来像噪声。见 `route-slices.ts`。
 */
export interface RouteSlice {
  /** 期望派到的 agentId */
  readonly route: string;
  /** 声明了这条路由的用例数 */
  readonly cases: number;
  /** 其中真的派对了的数量 */
  readonly hit: number;
  /** `hit / cases` */
  readonly accuracy: number;
  /**
   * 这条路由里有采样分歧的用例数（缺席 = 一条都没有）。
   *
   * 它决定这条路由的下降**能不能**当判据：有分歧的下降只报不算（见 `route-slices.ts`）。
   * 单独一个读数而不是把分歧折进 accuracy —— 折进去之后「派错了」与「派稳了但派错」
   * 会变成同一个数字，而前者是模型抖动、后者才是描述改坏了。
   */
  readonly disagreement?: number | undefined;
}

export interface EvalReport {
  /**
   * 报告结构版本（写侧恒为 `EVAL_REPORT_SCHEMA_VERSION`）。
   *
   * **读侧不要直接读它** —— 用 `reportSchemaVersion(raw)`：老报告没有这个字段，
   * 直接读会拿到 `undefined`，然后被当成「版本未知」和「坏报告」混在一起。
   */
  readonly schemaVersion?: number | undefined;
  readonly total: number;
  readonly passed: number;
  /**
   * 通过率 —— **样本级**微平均（`Σ passedSamples / Σ samples`），不是用例级比值。
   *
   * 两者在 `--repeat 1` 时数值相同（每条恰好一个样本），所以老报告的读法不变；
   * 开了重复采样之后才有区别，而样本级是唯一能让区间算得出来的口径 ——
   * 按用例数当分母，方差无从估计（3 条用例各跑 3 次，自由度不是 3 而是 9）。
   */
  readonly passRate: number;
  /**
   * 每条用例被采样的次数（`--repeat`）。缺席 = 没开重复采样，或**各条不一致**
   * （部分用例跑 3 次、部分跑 1 次时，整体区间没有共同的分母）。
   *
   * 写 1 而不是省略是不行的：1 意味着「每条跑了一次」，那是一个**可用点估计**的
   * 声明；缺席意味着「不知道」。回退门对这两者的处理不同（见 `gate`）。
   */
  readonly samples?: number | undefined;
  /**
   * 通过率的 Wilson 95% 区间（按**采样次数**算，不是按用例数）。
   *
   * 为什么是 Wilson 而不是 `p ± 1.96·σ`：样本量小（3~5 次）且 p 贴近 0/1 时，
   * 正态近似会算出越界的上下限（< 0 或 > 1），而 RSI 恰恰长期运行在「几乎全过」
   * 这个角落里。Wilson 在小样本与极端比例下都不越界，是这里唯一能用的近似。
   *
   * 一个刻意的近似：把同一条用例的 N 次采样当成独立伯努利试验。严格说它们不独立
   * （同一条提示词、同一个模型），真实方差会更大一点 —— 于是这个区间**偏窄**。
   * 偏窄的方向是「更容易判出显著性」，也就是更保守地保护判据（宁可漏报退步，
   * 不把噪声当退步）。这个方向是有意选的。
   *
   * 缺席 = 不知道（老报告 / 没开重复采样）—— 此时门退回点估计，与引入区间之前一致。
   */
  readonly passRateLow?: number | undefined;
  readonly passRateHigh?: number | undefined;
  readonly tokens: number;
  /** 全轮美元成本；`costKnown` 为 false 时这个 0 不代表免费（见 `costKnown`） */
  readonly costUsd: number;
  /**
   * 是否所有用例都给出了成本读数。
   *
   * 存在的理由：`costEstimate` 为 `undefined`（模型不在价格表内）与真 0 长得一样。
   * 拿总和 > 0 当「有读数」是错的 —— 一轮里只要有一条没定价，总和就偏低，
   * 而按偏低的总和判「更贵了」会漏掉真实的成本回退。所以由**逐条**读数推导。
   */
  readonly costKnown: boolean;
  readonly cases: readonly CaseResult[];
  /** 跑分时的全体资产指纹 —— 两个报告只有在指纹相同的语义下才可比 */
  readonly assetFingerprint: string;
  readonly agent: string;
  /**
   * 用例集指纹 —— **名字相同但断言被改过**是资产指纹看不出来的。
   *
   * 场景很具体：有人把 `expect_contains: 三条` 收紧成 `三条要点`，通过率掉了 20pt，
   * 而资产（技能/agent 正文）一个字节没动。只看 `assetFingerprint` 会把这读成
   * 「同样的资产，结果变差了 ⇒ 模型抖动」，真相是**判定标准变了**。
   */
  readonly caseFingerprint?: string | undefined;
  /** 生成报告的 harness 版本；缺席 = 老报告 */
  readonly harnessVersion?: string | undefined;
  /** 完成时刻（ISO 8601）；缺席 = 老报告 */
  readonly finishedAt?: string | undefined;
  /** 实际生效的模型名；缺席 = 老报告 */
  readonly model?: string | undefined;
  /**
   * 全轮实际尝试过的模型（各用例并集，按首次出现序）；缺席 = 老报告。
   *
   * 存在的理由：`model` 是单值，而 fallback 链会让一次 run 内部换模型。单值时
   * 「A → B 才跑完」会被记成「用了 A」，于是 `sameModel` 判据静默失效 ——
   * 基线降级过、候选没降级，通过率差异被读成 agent 的进退步。
   */
  readonly models?: readonly string[] | undefined;
  /** 全轮降级次数（各用例求和）；缺席 = 老报告 */
  readonly fallbackUsed?: number | undefined;
  /**
   * 全轮的**菜单签名集合**（去重排序）；缺席 = 至少一条用例没记。
   *
   * 为什么是集合而不是单值：同一批用例里菜单理论上只有一个，但「多轮用例跑到一半换了
   * 菜单」「一条裸用例没挂工具」都会让并集出现多个值。单值会把这两种情况压成一个数，
   * 而它们对「能不能比」的含义完全不同 —— 一个该警示，一个只是没工具。
   *
   * 三条读法（与 `models` 同一条纪律）：
   * - 缺席 ⇒ **不知道**（老报告 / 有跑崩的用例没留下根属性）—— 不能当「一样」用；
   * - `[]` ⇒ 整批都没挂工具 —— 这是**可确认的一致**，不是不知道；
   * - 多个值 ⇒ 这批用例内部菜单就不一致，通过率变化不能归因到单一次改动。
   */
  readonly menuHashes?: readonly string[] | undefined;
  /**
   * 全轮的**装配签名集合**（根 + 委派层，见 `run/menu-tree.ts`）；缺席 = 至少一条没记。
   *
   * 与 `menuHashes` 并列：`menuHashes` 只覆盖 run 根（上游的口径），
   * 「给子 agent 减掉一个技能」在它上面看不出变化。三条读法与 `menuHashes` 相同。
   */
  readonly assemblyHashes?: readonly string[] | undefined;
  /** 全轮的提示词资产版本表（`name@ver` 去重排序）；缺席 / `[]` 的读法同上 */
  readonly promptVersions?: readonly string[] | undefined;
  /**
   * 路由准确率（`routedTo === route` 的比例）。**缺席 = 没有一条用例声明了 `route`**。
   *
   * 为什么要一个独立读数而不是揉进 `passRate`：路由塌缩的典型形状是
   * 「通过率不变甚至微涨，但所有请求都派给了同一个 agent」——
   * 单一的 passRate 看不出来，而它同时废掉了意图层与成本模型（每次都走同一个重 agent）。
   */
  readonly routeAccuracy?: number | undefined;
  /**
   * 委派读数汇总（S1）：这一轮一共委派了几次、其中几次**空手**。
   *
   * 为什么值得一个报告级字段：结构优化的第一类故障是「委派还在、子 agent 却什么
   * 也做不成」（0.8.0 那个 bug）。逐条读数在 `cases[]` 里，但那个位置没人会去看 ——
   * 汇总一行才能让人第一眼就撞上「有委派但全空手」。
   *
   * 缺席 = 这一轮没有任何一条用例报过委派读数（老报告 / 远程）。
   */
  readonly delegation?: { readonly calls: number; readonly empty: number } | undefined;
  /** 参与路由计分的用例条数（分母）。缺席语义同 `routeAccuracy` */
  readonly routeCases?: number | undefined;
  /**
   * 按路由分片的准确率（逐条 `expect_route` 一组）。缺席 = 没有一条用例声明 `route`。
   *
   * 为什么必须随报告落盘：描述改动（`--knobs l1`）的前置条件就是「有路由用例」，
   * 而比较是**跨轮**的 —— 上一轮的用例定义已经不在手里，只有报告能把它带回来。
   * 与 `tags` 分片同一条纪律：只做可见性，不单独否决（否决仍看全局那一条）。
   */
  readonly routeSlices?: readonly RouteSlice[] | undefined;
  /**
   * 这一轮的路由读数是不是**真的**测到了东西（见 `ReportEnv.routeObservable`）。
   *
   * 缺席 = 老报告。`false` 时 `routeAccuracy` 仍然存在，但它与描述无关 ——
   * 拿它当判据就是在读一个常数。
   */
  readonly routeObservable?: boolean | undefined;
  /**
   * 因为提前收工而**没跑**的用例数。缺席 = 全部跑完（或这份报告早于这个字段）。
   *
   * 有值时这份报告不是一个完整样本：`total` 只是「跑了的那些」，通过率的分母也小。
   * 怎么读它取决于 `skipReason`：
   * - `budget`（或缺席，老报告）⇒ `gate` 判 `incomplete`，下一步是「加预算」；
   * - `decided` ⇒ 判定已经定在别处了，`gate` 只比跑过的那几条，理由里会说出来。
   *
   * 两者刻意不合并成一个 code：混在一起时，人会照着「加预算」的提示去重跑一份
   * 同样会被截断的报告。
   */
  readonly skipped?: number | undefined;
  /** 见上一段；缺席 = 老报告，按 `budget` 读 */
  readonly skipReason?: SkipReason | undefined;
  /** 本轮被用到的资产（按用例数降序）—— 提案选目标的数据来源 */
  readonly skillHits: readonly AssetHit[];
  /**
   * 按业务域聚合的读数（按用例数降序，同数按标签字典序）。缺席 = 没有任何用例写
   * `tags`（老工程 / 老报告）。
   *
   * 缺席与 `[]` 的区别同 `menuHashes`：缺席是「不知道」（没打标签），`[]` 不会出现
   * —— 没有标签就没有分片，这里刻意不写空数组，免得读的人以为「分了组但都是空的」。
   */
  readonly slices?: readonly SliceResult[] | undefined;
  /**
   * 判官的校准事实（缺席 = 这一轮没有判官参与判定）。
   *
   * 与逐条 `CaseResult.judge` 分开：那条回答「这条说了什么」，这条回答「判官的结论
   * 凭什么可信」。把校准塞进每条用例会让同一份事实重复几十遍，而它本来是一轮一个。
   */
  readonly judgeCalibration?: JudgeCalibrationInfo | undefined;
}
