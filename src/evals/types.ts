/**
 * Harness —— 评测模型。
 *
 * 一个 eval case = 一段任务 + 一组**从 trace 就能断言**的期望。刻意不用 LLM 当裁判：
 * 裁判本身不确定，RSI 就没法判断自己的改动是不是真的变好了（会把随机波动当成进步）。
 *
 * 断言覆盖「结果对不对」「过程对不对」：
 * - 结果：`contains` / `notContains` / `matches` —— 最终文本
 * - 过程：`tools`（顺序）、`toolCounts`（次数）、`toolArgs`（入参）、`skills`（命中能力）
 * - 边界：`ok`（收尾状态）、`maxTokens`、`maxIterations`
 * 全部是规则式判定，没有一条依赖模型 —— 裁判不确定，RSI 就会把随机波动当进步。
 */

import { fingerprint } from '../util/hash.js';
import type { StruggleSummary } from './struggle.js';

export interface ToolArgExpect {
  readonly tool: string;
  /** 入参文本里必须出现的子串 */
  readonly substring: string;
}

export interface EvalExpect {
  readonly contains?: readonly string[];
  readonly notContains?: readonly string[];
  readonly matches?: string;
  /** 必须出现的工具名，按出现顺序（子序列匹配，允许中间夹别的调用） */
  readonly tools?: readonly string[];
  /** 工具名 → **精确**调用次数（与 `tools` 的子序列语义不同，刻意分开） */
  readonly toolCounts?: Readonly<Record<string, number>>;
  /** 某工具的入参必须包含某子串（至少一次） */
  readonly toolArgs?: readonly ToolArgExpect[];
  /** 必须命中的技能（去重集合的子集，不看次数） */
  readonly skills?: readonly string[];
  readonly ok?: boolean;
  /** 最多允许多少 token（超了算失败）—— 用它把「靠堆循环混过去」挡在门外 */
  readonly maxTokens?: number;
  readonly maxIterations?: number;
}

/**
 * 用例的分组。`train` 参与归因与提案；`holdout` 只在候选选定后验一次。
 *
 * 两者不分的后果不是「评测不够多」，而是**闭环必然过拟合**：提案照着验收用例改，
 * 验收门当然会放行。留出集一旦被用来挑候选，它就变成了 train —— 所以
 * `runCycle` 里留出集只跑一次，且不参与排序。
 */
export type EvalSplit = 'train' | 'holdout';

export interface EvalCase {
  readonly name: string;
  /** 首轮任务原文。多轮用例的后续轮次在 `followUps` 里 */
  readonly task: string;
  /**
   * 后续轮次（只有多轮用例才有）。首轮永远是 `task`，这里存第 2 轮起的用户输入。
   *
   * 为什么单独一个字段而不是把整段塞进 `task`：`task` 被 harvest、报告、evidence
   * 三处当成「一句话任务」消费，变成数组会让这三处全部失真。多轮是**增量**语义。
   */
  readonly followUps?: readonly string[] | undefined;
  readonly expect: EvalExpect;
  /**
   * 期望被派到的 agentId（frontmatter `route`）。**只有意图层用例才写它**。
   *
   * 为什么它与 `expect` 分开：`expect` 判的是「回答对不对」，`route` 判的是
   * 「该谁回答」。这两件事会独立退化 —— 派错的 agent 也可能答对（它恰好也知道），
   * 于是只看通过率的门会放过一次真正的路由塌缩（所有话都派给同一个 agent）。
   */
  readonly route?: string | undefined;
  /** 缺省 `train`：老用例不必改一个字也能继续用 */
  readonly split?: EvalSplit | undefined;
  /**
   * 留出集的**批次号**（frontmatter `phase`，正整数）。只对 `split: holdout` 有意义。
   *
   * 存在的理由不是「分类好看」，是**让留出集可以被消耗**：一批只用一次，用完必须换批。
   * 不分期时，30 轮 × 每轮 5% 显著性的累积假阳性约 78% —— 闭环越转越自信，
   * 而每一轮的门都在「合法地」放过一点噪声（RRSI 的对照组就是这么长出来的）。
   *
   * 缺席 = 未分期：整份留出集算作**同一批**。此时消耗仍被记录、复用仍被计数并出声，
   * 但**不硬拦** —— 老工程加一个字段之前，行为不该被悄悄改掉（那是 breaking change，
   * 而且会被读成「RSI 忽然不干活了」）。声明了 `phase` 的工程才进入强制模式。
   */
  readonly phase?: number | undefined;
  /**
   * 这条用例要水合的记忆键（frontmatter `memory_keys`）。缺席 = 不接记忆（裸 agent）。
   *
   * 存在理由：记忆一旦参与，「同一条用例两次跑结果不同」就是**设计如此**而不是抖动。
   * 用例不声明它走不走记忆，评测与线上到底测的是不是同一个东西就无从判断 ——
   * 而这件事只能由用例自己说，因为「该带哪些键」是任务语义，不是全局配置。
   *
   * 种子刻意只支持「空 store + 这些键」：预置内容需要一个格式（JSON？md 旁挂？），
   * 那要等业务框架的记忆形态定下来再定，现在猜一个格式只会提前锁死设计。
   */
  readonly memoryKeys?: readonly string[] | undefined;
  /** 来源文件（报错定位） */
  readonly path: string;
}

export interface CaseResult {
  readonly name: string;
  /**
   * 这条用例的任务原文。
   *
   * 存在理由：`harness harvest --from-report` 要按 traceId 反查任务，而 trace 里
   * 没有任务原文 —— 报告是唯一能把它带回来的地方。缺了它，回流只能靠人手打一遍。
   */
  readonly task: string;
  readonly passed: boolean;
  readonly failures: readonly string[];
  /**
   * 这条用例被**采样**了几次（`--repeat n`）。缺席 = 1（没开重复采样，或老报告）。
   *
   * 与 `turns` 不是一回事：`turns` 是同一段对话往深处走一轮（被测对象变了），
   * `samples` 是同一段对话从头再来一遍（只减小测量噪声，被测对象不变）。混成一个
   * 字段会让「多轮用例跑了一次」与「单轮用例跑了三次」在报告里长得一样。
   *
   * 缺席而不是写 1：老报告没有这个字段，而「跑了一次」与「不知道跑了几次」在
   * 判据里的权重不同 —— 只有前者能用点估计当结论。
   */
  readonly samples?: number | undefined;
  /**
   * 这 `samples` 次里通过了几次。缺席 = `passed ? 1 : 0`（老报告 / 未重复采样）。
   *
   * `passed` 是它的**过半**判定（`passedSamples * 2 >= samples`），不是「全部通过」：
   * 温度不为 0 时要求次次通过，等于把长尾当退步，RSI 会因此拒绝所有正常改动。
   * 判「有没有退步」的活交给 `EvalReport.passRate` 的区间，而不是这个布尔。
   */
  readonly passedSamples?: number | undefined;
  readonly tokens: number;
  /**
   * 这条用例花了多少美元；`undefined` = 没有读数（脚本客户端，或模型不在价格表内）。
   *
   * 与 `tokens` 并列而不是取代它：token 是**可比**的（跨模型、跨时间都稳定），
   * 成本是**可决策**的（预算、报价、值不值得再跑一轮）。两者回答的不是一个问题。
   * 这里刻意不用 `0` 表示「没读数」—— 那会让「免费」与「不知道」变成同一个数，
   * 而回归门必须能区分它们。
   */
  readonly costUsd: number | undefined;
  readonly iterations: number;
  /**
   * 行为摘要三读数（agentia `runSummary`）+ 上面的 iterations = 归因四维。
   * 缺席 = 无 trace（不知道）；`peakContextTokens: undefined` = 有 trace 但 usage 没报（不是 0）；
   * 0 = 确认 0 次。四维把「上下文撑爆 / 绕圈 / 工具选错」与「结果不对」分开。
   */
  readonly peakContextTokens?: number | undefined;
  readonly compactions?: number | undefined;
  readonly toolCalls?: number | undefined;
  /** 挣扎信号（agentia `struggleSignals`）：断言过了但过程费劲。缺席 = 无 trace / 老报告 */
  readonly struggle?: StruggleSummary | undefined;
  readonly durationMs: number;
  readonly stopReason: string;
  /** 断言失败时给出最终文本，便于人眼看（裁剪到 400 字） */
  readonly excerpt: string;
  /**
   * 本次运行的 traceId —— 报告与 `harness trace <id>` 的交叉引用。
   * 跑崩 / 超时时没有可用 trace，此字段缺席（不是空串）。
   */
  readonly traceId?: string | undefined;
  /**
   * 本次实际**尝试过**的模型（去重、按首次出现序）。缺席 = 没有可用 trace
   * （首轮就抛异常），或这是老报告。
   *
   * 与 `EvalReport.model`（生效模型，单值）并列而不是取代它：那个回答「配了哪个」，
   * 这个回答「真用了哪些」。接上 fallback 链之后两者会在降级发生后分叉，而
   * 「两份报告能不能比」要读的正是后者。
   */
  readonly models?: readonly string[] | undefined;
  /**
   * 本次发生了几次模型降级。缺席语义同 `models`。
   *
   * 写 0 而不是省略：`0` 是「有 trace、明确没降级」，缺席是「不知道」——
   * 两者混成一个会让门分不清「没降级」与「老报告没记」。
   */
  readonly fallbackUsed?: number | undefined;
  /**
   * 实际跑了几轮。单轮用例缺席（老报告兼容），多轮用例 ≥ 2。
   *
   * 存在的理由：报告只记 `task`（首轮），不带这个数时人看不出「这条用例失败在第
   * 二轮追问」——而多轮失败与单轮失败的修法完全不同。
   */
  readonly turns?: number | undefined;
  /** 第一处非正常收尾的轮次（1-based）。全部正常时缺席 */
  readonly failedTurn?: number | undefined;
  /**
   * 这条用例属于哪个分组。缺席 = `train`（老报告兼容），由 `runOne` 透传。
   * 报告是 `harness evidence` / `harvest --from-report` 的唯一任务来源，分组也必须随它落盘。
   */
  readonly split?: EvalSplit | undefined;
  /**
   * 留出集的批次号（由 `runOne` 从用例透传）。缺席 = 未分期或不属于留出集。
   *
   * 报告必须带上它：`splitReport` 之后「哪一批被用掉了」只能从这一处读出来，
   * 而消耗账又是**跨轮**的（下一轮读它才知道还剩哪批没用）。
   */
  readonly phase?: number | undefined;
  /** 本次实际调用过的技能（去重）—— RSI 据此判断「该改哪个文件」 */
  readonly skills: readonly string[];
  /** 本次实际委派过的子 agent（去重） */
  readonly subagents: readonly string[];
  /**
   * 本条的**菜单签名**（run 根属性 `tools.menuHash`，上游 0.10.15 起有常量名）。
   *
   * 与 `models` 并列而不是并进 `tokens` 那一堆：它回答的不是「花了多少」，而是
   * 「这条用例被测的那个东西是不是同一个」。缺席 = 这条没挂工具（合法），
   * 或这条的多个轮次出现了两个不同的菜单（那它的差异无法归因）。
   */
  readonly menuHash?: string | undefined;
  /** 本条的提示词资产版本表（run 根属性 `prompts.versions`）；缺席 = 没有带版本的资产 */
  readonly promptVersions?: string | undefined;
  /**
   * 期望被派到的 agentId（由 `runOne` 从用例的 `route` 透传）。
   *
   * 为什么报告里要存一份「期望」：`routeAccuracy` 是**跨轮**读的（这一轮的候选报告
   * vs 上一轮的基线报告），而基线报告是上一个进程写的 —— 那时候的用例定义已经不在
   * 手里了。不随结果落盘，就等于每次比较都少一半信息。
   */
  readonly expectRoute?: string | undefined;
  /**
   * 本条**实际**被派到的 agentId。缺席 = 这条不是意图层用例，或执行器没采到。
   *
   * 只有 `expectRoute` 与 `routedTo` 都有值的那条才进 `routeAccuracy`，
   * 否则「没测」会被算成「测错」。
   */
  readonly routedTo?: string | undefined;
}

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
  /** 参与路由计分的用例条数（分母）。缺席语义同 `routeAccuracy` */
  readonly routeCases?: number | undefined;
  /** 本轮被用到的资产（按用例数降序）—— 提案选目标的数据来源 */
  readonly skillHits: readonly AssetHit[];
}

/**
 * 用例集指纹：名字 + 任务原文 + 后续轮次 + 断言 + 分组，按名字排序后取哈希。
 *
 * **不含 `path`**：把 `evals/a.md` 改名成 `evals/01-a.md` 不该让两份报告失去可比性 ——
 * 指纹要覆盖「判定标准」，不覆盖「文件放哪」。
 */
export function caseSetFingerprint(cases: readonly EvalCase[]): string {
  const rows = cases
    .map((c) => ({
      name: c.name,
      task: c.task,
      followUps: c.followUps ?? [],
      expect: c.expect,
      split: c.split ?? 'train',
      // 批次号进指纹：重新分期等于换了留出集，而「这批验过的东西」与之前那批不是同一把尺子。
      // 只在有值时进 —— 给每条老用例平白加一个 `phase: undefined` 会让所有既有报告
      // 立刻变成「用例集变了」（与下面 memoryKeys 同一个理由）。
      ...(c.phase !== undefined ? { phase: c.phase } : {}),
      // 只在**非空**时进指纹：给每条老用例平白加一个 `memoryKeys: []` 会让所有
      // 既有报告立刻变成「用例集变了」，那不是判定标准变了，只是我们换了个写法
      ...(c.memoryKeys !== undefined && c.memoryKeys.length > 0
        ? { memoryKeys: c.memoryKeys }
        : {}),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return fingerprint(JSON.stringify(rows));
}
