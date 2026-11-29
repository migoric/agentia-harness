/**
 * Harness —— 评测模型。
 *
 * 一个 eval case = 一段任务 + 一组**从 trace 就能断言**的期望。刻意不用 LLM 当裁判：
 * 裁判本身不确定，RSI 就没法判断自己的改动是不是真的变好了（会把随机波动当成进步）。
 *
 * 断言覆盖「结果对不对」「过程对不对」「世界变了没有」：
 * - 结果：`contains` / `notContains` / `matches` —— 最终文本
 * - 过程：`tools`（顺序）、`toolCounts`（次数）、`toolArgs`（入参）、`skills`（命中能力）
 * - 世界：`effects` —— 工具桩维护的外部状态（订单、库存）最终是什么样
 * - 边界：`ok`（收尾状态）、`maxTokens`、`maxIterations`、`maxDurationMs`
 * 全部是规则式判定，没有一条依赖模型 —— 裁判不确定，RSI 就会把随机波动当进步。
 *
 * `effects` 是这里面唯一**不看被测对象自己说了什么**的判据：文本可以编，调用序列
 * 可以凑，但订单状态是不是 refunded 只有世界知道。
 */

import { fingerprint } from '../util/hash.js';
import type { Assignment as KvAssignment } from '../util/kv.js';
import { type JudgeRecord, type Rubric, rubricFingerprint } from './judge.js';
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
  /**
   * 运行结束后「外部世界」必须变成什么样（`orders.42.status=refunded`）。
   *
   * 与 `toolArgs` 的分工是这个文件里最要紧的一条：`toolArgs` 证明「它带着 orderId
   * 调了退款工具」，`effects` 证明「订单真的退了」。业务 agent 的失败绝大多数在后者
   * —— 工具可以带着正确入参返回 error，模型也可以什么都没调就回一句「已处理」，
   * 而这两种错在只看文本与调用序列时都是满分。
   *
   * 世界由工具桩（`tools/*.json`）维护；工程没有桩时这条断言无法成立，加载期就拒绝。
   */
  readonly effects?: readonly Assignment[] | undefined;
  /**
   * 单次运行最多允许多长时间（毫秒）。业务 SLA 通常是硬指标，而它此前只被记录、
   * 从不被判 —— 一个慢了三倍的改动在报告里只是一个更大的数字。
   *
   * 判的是**单次**运行时长，不是 `--repeat` 的求和（`CaseResult.durationMs` 在
   * 重复采样时是总和，而断言发生在聚合之前 —— 这是刻意的，判据要看一次请求多慢）。
   */
  readonly maxDurationMs?: number;
}

/** `path=value`，见 `util/kv.ts` —— 初始世界与终态断言共用同一个形状 */
export type Assignment = KvAssignment;

/** 一条副作用断言的读数：期望什么、实际是什么 */
export interface EffectReading {
  readonly path: string;
  readonly expected: unknown;
  /** 世界里没有这个键时缺席（`undefined` 与「读到了 undefined」在 JSON 里分不开） */
  readonly actual?: unknown;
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
   * 只有键没有内容时，从空 store 水合出来的仍是空 —— 要带历史就配 `memorySeed`
   * （frontmatter `memory_seed: memory.json`，格式见 `evals/memory-seed.ts`）。
   */
  readonly memoryKeys?: readonly string[] | undefined;
  /**
   * 记忆种子（frontmatter `memory_seed`，相对用例文件的 JSON 路径）。
   *
   * 顶层键 = 记忆键，值 = 任意 JSON，原样存进 store 再水合。缺省不写 `memory_keys`
   * 时，水合的键就是种子的全部顶层键（写了一条记忆却忘了声明水合，等于没写）。
   *
   * 它**进** `caseSetFingerprint`：换了种子就是换了起点，两份报告不再可比 ——
   * 而这比「少了几个字的提示词」更容易被忽略，症状也更像模型退化。
   */
  readonly memorySeed?: Readonly<Record<string, unknown>> | undefined;
  /**
   * 业务域标签（frontmatter `tags`）。**一个用例可以属于多个域**。
   *
   * 存在理由：业务 agent 的通过率不是一个数，是六七个域各一个数。只有一个总
   * 通过率时，「售后 100%、物流 40%」会被平均成 70% 看起来还行 —— 而真正要修的
   * 那一个域被稀释掉了。分片把这件事变成**可见**的。
   *
   * 刻意**不进** `caseSetFingerprint`：标签不改变判定标准（同一份断言、同一个任务），
   * 只改变「怎么看结果」。给它标签不等于收紧/放松了标准，让它进指纹会让所有
   * 既有报告在补标签那一刻一起失去可比性 —— 而那次改动根本没动判定。
   *
   * 同样刻意**不参与否决**：一个域常常只有 3~5 条用例，掉 1 条就是 -20pt，
   * 分片级通过率判据会在小样本上疯狂假阳性。「由过变挂」的否决仍由全局
   * `regressedCases` 承担（它按用例名判，与分片无关），分片只负责指出**它在哪个域**。
   */
  readonly tags?: readonly string[] | undefined;
  /**
   * 工具桩的初始世界（frontmatter `seed`，形如 `orders.42.status=pending`）。
   *
   * 业务用例的起手从来不是空的：一个「退款失败后怎么办」的用例，前提是那个订单
   * 已经付过款。没有 `seed` 时每个场景都得在提示词里让 agent 自己先把数据造出来
   * —— 那测的是「模型会不会伪造数据」，不是「它会不会处理退款失败」。
   *
   * 每次运行（含 `--repeat` 的每一次采样）都重置成它，见 `RunOptions.worldSeed`。
   */
  readonly seed?: readonly Assignment[] | undefined;
  /**
   * 参数化数据源（frontmatter `variants`，相对用例文件的 CSV 路径）。
   *
   * 一条模板 × N 行 = N 条用例（`refund[42]`、`refund[43]`…）。业务场景天然是
   * 「同一个任务、二十组数据」，复制二十个 Markdown 的代价不是麻烦，而是**改一处
   * 判定标准要改二十遍** —— 漏一处就是一个永远通过的死用例。
   *
   * 展开在加载期完成（`evals/variants.ts`），下游看不到这个概念：报告里它们就是
   * 一批独立用例。
   */
  readonly variants?: string | undefined;
  /**
   * 评分清单（frontmatter `judge: rubrics/refund.md`，加载期读成 `Rubric`）。
   *
   * 清单是逐条问句，判官只答 yes/no，聚合是算术（见 `evals/judge.ts`）。默认只留读数、
   * 不进 `passed`；要它参与判定得写 `judgeGate` 并先过校准。清单内容进指纹 —— 改一条
   * 问句就是改判定标准。
   */
  readonly judgeRubric?: Rubric | undefined;
  /** 清单里「满足」的最低比例（frontmatter `judge_min`，缺省 1 —— 缺省不许打折） */
  readonly judgeMin?: number | undefined;
  /**
   * 判官是否参与判定（frontmatter `judge_gate: true`）。要求 `evals/judge-gold.json`
   * 的校准样本 ≥ 8 条且一致率 ≥ 0.85，否则**跑之前**就拒绝 —— 没校准的判官
   * 拦下的东西将近一半是它自己看错。
   */
  readonly judgeGate?: boolean | undefined;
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
   * 这条用例的业务域标签（由 `runOne` 从用例透传）。
   *
   * 报告必须自己带一份：分片是**跨轮**看的（这一轮哪个域在退步），而上一轮的用例
   * 定义已经不在手里 —— 只有报告能把它带回来。这与 `expectRoute` 同一个理由。
   */
  readonly tags?: readonly string[] | undefined;
  /**
   * 这条用例**实际水合了**哪些记忆键（运行时决定：`memory_keys` 或种子的顶层键）。
   *
   * 与 `expectRoute` 同一个理由：报告要能自证条件。`memory_keys` 在用例里、
   * 而报告要跨轮比对 —— 上一轮的用例定义已经不在手里，只有报告能把它带回来。
   * 缺席 = 这条没接记忆（裸 agent），不是「不知道」。
   */
  readonly memoryKeys?: readonly string[] | undefined;
  /**
   * 留出集的批次号（由 `runOne` 从用例透传）。缺席 = 未分期或不属于留出集。
   *
   * 报告必须带上它：`splitReport` 之后「哪一批被用掉了」只能从这一处读出来，
   * 而消耗账又是**跨轮**的（下一轮读它才知道还剩哪批没用）。
   */
  readonly phase?: number | undefined;
  /**
   * 副作用断言的实际读数（只在用例声明了 expect_effects 时出现）。
   *
   * 存读数而不只存失败原因：一条通过的 effects 断言若不在报告里留下痕迹，
   * 就没人能确认它到底验了什么 —— 路径写对但值永远相等的那种，会变成一条
   * 永远通过的死用例，而它对 RSI 是负资产（会掩盖真回归）。
   */
  readonly effects?: readonly EffectReading[] | undefined;
  /**
   * 判官读数（用例配了 `judge` 且这一轮开了 `--judge` 才有）。见 `evals/judge.ts`。
   * 默认不进 `passed`：只有 `gate: true`（写了 `judge_gate` 且校准通过）时判坏才算失败。
   */
  readonly judge?: JudgeRecord | undefined;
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

// 报告侧类型定义在 `report-types.ts`：本文件已到 400 行上限，而两者的变化原因不同 ——
// 这里定义「一条用例长什么样」，那里定义「一轮跑分长什么样」。
// 类型 re-export 保持既有导入面（`from './types.js'`）不变。
export type { AssetHit, EvalReport, ReportEnv, SliceResult } from './report-types.js';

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
      // 起点也是判定标准的一部分：`seed` 与 `memorySeed` 换了，测的就不是同一个场景。
      // 不进指纹的后果是「改了前置状态」被读成「模型退步」—— 而这类改动通常只改一行，
      // 没人会想到要去查用例集指纹。同样只在有值时进（老用例不必改写）。
      ...(c.seed !== undefined && c.seed.length > 0 ? { seed: c.seed } : {}),
      ...(c.memorySeed !== undefined ? { memorySeed: c.memorySeed } : {}),
      // 评分清单同理：改一条问句就是改判定标准，而清单是**另一个文件**，
      // 不把它折进指纹的话「同一批用例集」会在清单被改后仍然显得可比
      ...(c.judgeRubric !== undefined
        ? {
            judge: rubricFingerprint(c.judgeRubric),
            judgeMin: c.judgeMin ?? 1,
            judgeGate: c.judgeGate === true,
          }
        : {}),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return fingerprint(JSON.stringify(rows));
}
