/**
 * 一轮 RSI 的落盘记录 —— 从 `types.ts` 拆出（2026-11-29）。
 *
 * 理由与 `change-manifest.ts` 同一先例：types.ts 顶在 400 行守卫上，而本类型是
 * 全仓注释密度最高的一个（每个字段都要写清「缺席意味着什么」，否则读老记录的人
 * 只能靠猜）。本文件不 import 任何 rsi 模块的运行时代码，只取类型，谁都能引。
 * `types.ts` 继续 re-export，老导入路径不变。
 */

import type { EvalReport } from '../../evals/types.js';
import type { CycleBudget, FailureMode, Proposal, VerifyOutcome } from '../types.js';

export type SearchCostUnit = 'usd' | 'token';

/**
 * 候选搜索里的一个坐标（通过率 × 成本代理）。由 `cycle/pareto.ts` 算：
 * `onFront` 表示没有任何候选同时在通过率与成本上都不差且至少一项更好。
 * 成本单位不同（美元 vs token）的候选互不支配 —— 见 `pareto.ts` 的口径说明。
 */
export interface ParetoPoint {
  readonly proposalId: string;
  readonly passRate: number;
  readonly cost: number;
  readonly costUnit: SearchCostUnit;
  readonly onFront: boolean;
  readonly dominatedBy?: string | undefined;
}

/** 本轮「合并候选」的那一次尝试（只在本轮出现 ≥2 条同目标可用候选时才有） */
export interface SearchMergeFacts {
  readonly from: readonly [string, string];
  readonly proposalId?: string | undefined;
  readonly ok: boolean;
  /** 没并成（冲突 / 合并候选被门拒 / 预算不够）时的原因 */
  readonly reason?: string | undefined;
}

/**
 * 候选搜索（`--search <n>`）的读数。
 *
 * 缺席 = 没开搜索（first-acceptable：第一条通过即赢家，其余不验证）。开了就落：
 * 验了哪些候选、哪些够格、Pareto 前沿是哪几条、赢家是谁、合并试得怎么样 ——
 * 「为什么采纳了 B 而不是先验的 A」在记录里必须能直接读出来，而不是靠重放。
 */
export interface SearchFacts {
  readonly limit: number;
  /** 进入验证的候选提案 id（含合并候选，按验证顺序） */
  readonly verified: readonly string[];
  /** 过门且过「值得采纳」判据的候选 id */
  readonly viable: readonly string[];
  /** Pareto 前沿的候选 id（按验证顺序） */
  readonly front: readonly string[];
  readonly winner?: string | undefined;
  readonly merge?: SearchMergeFacts | undefined;
}

export interface CycleReport {
  /**
   * 记录格式版本（写入侧打标，读取侧据此迁移）。
   *
   * 可选**只为兼容旧记录**：版本化（2026-11-24）之前写下的 JSON 没有这个字段，
   * `cycles.ts` 按 0 处理。新增/改名字段时必须同时想「老记录怎么办」。
   */
  readonly schema?: number | undefined;
  /** 本轮 id（时间戳 + 序号），也是落盘文件名 |
   *  有它才能把「CLI 打印的这一轮」与「.workspace 里那份记录」对上 */
  readonly cycleId: string;
  /**
   * 本轮开始的时刻（ISO 8601）。
   *
   * 可选**只为兼容旧记录**（本字段 2026-11-22 起才写）：账本曾用文件名
   * （`2026-11-21T23-13-14-044Z`）正则反解时间 —— 那等于把**命名格式**变成隐式接口，
   * 改一次命名就让排序静默退化（解析失败回落 0，最该被记住的教训被排到最后）。
   * 新记录一律写字段；读的时候字段优先、文件名只作兜底。
   */
  readonly at?: string | undefined;
  readonly modes: readonly FailureMode[];
  /**
   * 本轮里**不是资产缺陷**的那些失败（`kind: 'engineering'`：端点报错 / 超时 / run 抛出）。
   *
   * 与 `modes` 分开而不是混在里面，是因为它们在这一轮的**处置**完全不同：`modes`
   * 里的每一条都可能变成一条提案（花钱、跑评测、改文件），而这里的每一条都不许 ——
   * 改提示词修不好一次 401。混在一起时，`proposals.length === 0` 既可能是「模型想
   * 不出来」也可能是「这一轮根本不该提案」，而两者的下一步相反（继续试 vs 去查端点）。
   *
   * 缺席 = 这一轮没有工程故障（或旧记录）。刻意不写空数组，与 `pending` / `ablate`
   * 同一条口径：那一轮的真相就是「没有这件事」。
   *
   * 落盘而不是只打一行日志：`rsi --rounds 5` 连跑时，看板上「这一轮 0 采纳」有
   * 两种原因，而只有这一个字段能把它们分开 —— 其中一种根本不需要再跑一轮。
   */
  readonly engineering?: readonly FailureMode[] | undefined;
  readonly proposals: readonly Proposal[];
  readonly verified: readonly VerifyOutcome[];
  readonly accepted: readonly Proposal[];
  readonly rejected: readonly { proposal: Proposal; reason: string }[];
  /** 本轮开始前的基线报告（未采集到失败时为 undefined） */
  readonly baseline: EvalReport | undefined;
  /** 只验证不落盘（人审模式）—— 落盘记录里必须自证，否则事后分不清「采纳了没」 */
  readonly dryRun: boolean;
  /** 本轮累计美元成本（提案 + 基线 + 已验证的候选） */
  readonly costUsd: number;
  /**
   * 本轮累计 token（提案 + 基线 + 已验证的候选）。
   *
   * 与 `costUsd` 并列而不是塞进 `budget` 的理由：`budget` 只在设了上限时存在，
   * 而 token 数是**每一轮都想知道**的（`--rounds` 下累加、判断「第 3 轮突然变贵」
   * 时它是唯一不依赖价格表的读数）。旧记录没有这个字段（读侧按 0 取）。
   */
  readonly tokens?: number | undefined;
  /**
   * 本轮**余额差额**（跑前余额 − 跑后余额）—— 与单价无关的那本账。
   *
   * 与 `costUsd` 并存的理由，是它们回答的不是同一个问题：
   * - `costUsd` 是**估算**（单价 × token），单价是外部事实且分时变动；
   * - `billed` 是**账单**，账户里真的少掉多少。
   *
   * ⚠️ 它是**下界**，不是精确值，两重截断：结算可能滞后；余额只保留两位小数
   * （实测：7459 token 的一轮在 ¥2.94 的账户上读出差值 0）。所以：
   * - 它有值**不**代表 `costKnown` 变 true（仍未确认精确金额）；
   * - 它只用于两件事：判断「累计下界是否已超上限」（充分条件），以及事后对账；
   * - `costUsd` 会被它上推（`Math.max`），不会被它下压。
   *
   * 缺席 = 这一轮没做余额对账（端点不支持 / 接口失败 / 显式关闭）。
   */
  readonly billed?:
    | {
        /** 账户币种（`CNY` / `USD`） */
        readonly currency: string;
        /** 原币金额，**没被汇率污染**（审计看这个） */
        readonly amount: number;
        /** 折算成美元后的金额 */
        readonly usd: number;
        /** 折算率；币种是 USD 时缺席 */
        readonly perUsd?: number | undefined;
      }
    | undefined;
  /** 所有参与比较的报告都有成本读数；false 时 `costUsd` 偏低，预算闸不可用 */
  readonly costKnown: boolean;
  /** 预算闸的结论；没设上限时为 undefined */
  readonly budget: CycleBudget | undefined;
  /**
   * 本轮提案器**实际看到**的「试过但没成立」条目数。
   *
   * 三态，缺一不可：
   * - `undefined` = 本轮根本没提案（基线就超预算 / 没有失败模式可归因）；
   * - `0` = 提了案，但仓里还没有教训可参考；
   * - `N` = 提了案，提示词里带了 N 条历史。
   *
   * 刻意不用「早停时也写 N」的写法：那会让「提案器看到了 3 条历史」与「跑都没跑到
   * 提案那一步」在记录里长得一样，而这正是审计最想分开的两件事。
   *
   * 记它的理由：账本回灌是**软约束**（写进提示词），不落这个数就永远看不出
   * 「提案器到底有没有看到历史」—— 而它恰恰是最容易接线漏掉的一环。
   */
  readonly historyConsulted?: number | undefined;
  /**
   * 本轮提案器**实际看到**的「成立过的改动」条数（A3）。
   *
   * 与 `historyConsulted` 同一套三态（缺席 = 没走到提案；0 = 提了但仓里还没有成功
   * 改动可参考；N = 提示词里带了 N 段）。分开记的理由：这两段是**相反方向**的软化，
   * 一条读数合并会让「提案器只看到失败史」与「两条都看到了」长得一样。
   */
  readonly successesConsulted?: number | undefined;
  /**
   * 这一轮**实际用了哪一批**留出集，以及用之前它被用过几次。
   *
   * 缺席三义（读的人必须分得开，别压平）：
   * - 工程没有留出集 ⇒ 这一轮根本没这一步；
   * - `priorUses: 0` ⇒ 这一批是第一次用（正常）；
   * - `priorUses: N > 0` ⇒ 未分期工程的复用，此时 `enforced` 为 false ——
   *   假阳性正在累积，而系统按设计**没有拦**（拦了等于给老工程一个 breaking change）。
   *
   * 把 `enforced` 一起落盘，是因为「复用 N 次」这件事有两种完全不同的含义：
   * 强制模式下它不可能出现（出现就是 bug），未分期模式下它是已知的债。
   */
  readonly holdoutBatch?:
    | {
        readonly phase: number;
        readonly cases: readonly string[];
        readonly priorUses: number;
        readonly enforced: boolean;
        /**
         * 这一轮**回流成 train** 的留出用例名（`promote.ts`）。缺席 = 旧记录 /
         * 没走到这一步；`[]` = 走了这一步、一条都没转（通过否决，或认不准）。
         *
         * 为什么它值得落盘：它是「下一轮的输入变了」的唯一证据。`--rounds` 的停止
         * 规则据此判断该不该再跑一轮 —— 一个被留出集拒掉的提案，如果同时把抓到的
         * 用例转进了 train，那这一轮买到的不是失败，而是一条新的判据；此时收工等于
         * 把刚买到的东西丢掉（见 `rounds.ts`）。
         */
        readonly promoted?: readonly string[] | undefined;
      }
    | undefined;
  /**
   * 这一轮是不是**简化轮**（净简化配额触发），以及为什么。
   *
   * 缺席 = 旧记录（配额是 2026-11-27 才有的）。写 `required: false` 与缺席不是一回事：
   * 前者是「算过，这轮不需要简化」，后者是「那时还没有这个概念」。
   */
  readonly shrink?:
    | {
        readonly required: boolean;
        readonly reason?: string | undefined;
        readonly sinceShrink: number;
        readonly growth: number;
        readonly basis: 'cost' | 'tokens' | 'mixed' | 'unknown';
        /**
         * 自上次净简化以来，因成本被门拒的改写次数（2026-12-02 才有）。
         *
         * 落盘的理由是审计：「这一轮为什么变成简化轮」必须能从记录里看出来。缺席 =
         * 旧记录，不能读成 0 —— 0 的意思恰恰是「算过，一次都没被成本拒」。
         */
        readonly costRejects?: number | undefined;
      }
    | undefined;
  /**
   * 通过门、但按 `--require-approval` 等人批的结构改动（2026-12-02 起）。
   *
   * 三态：缺席 = 没有待批（绝大多数轮次）；有值 = 这一轮的赢家被扣在审批队列里。
   * 它与 `accepted` **互斥**：一条提案要么已落盘，要么在等人批，不能两边都算 ——
   * 否则「这轮采纳了 1 条」与「资产其实没变」会同时出现在同一份记录里。
   */
  readonly pending?:
    | readonly { readonly id: string; readonly target: string; readonly level: number }[]
    | undefined;
  /** 本轮记录的落盘路径（dryRun 也写：人审需要证据） */
  readonly path: string;
  /**
   * 本轮的**备用尝试**：首选目标被否之后，换了一个目标再提一次案。
   *
   * 缺席 = 没发生（首选就通过了，或者根本没有可换的目标）。它必须落盘，否则
   * 「这轮为什么比上轮贵一倍 / 为什么多了一条提案」在记录里看不出因果 ——
   * `proposals` 里只是多了一条，读的人会以为是模型自己提了两个。
   */
  readonly alternate?:
    | {
        readonly modeId: string;
        /** 已经试过、本轮被排除的目标（按提及顺序） */
        readonly avoided: readonly string[];
        /** 这次换上的目标 */
        readonly target: string;
      }
    | undefined;
  /**
   * 本轮的消融对照（`--ablate` 开启时才存在）。
   *
   * 三态：缺席 = 没开消融；`proposed: 0` = 开了但没有可消融的技能（没被调用过 /
   * 都已退役）—— 「没试」与「试了、技能确实有用」在记录里必须分得开。
   */
  readonly ablate?:
    | {
        /** 本轮进入验证的消融提案数（≤ maxAblate） */
        readonly proposed: number;
        /** 超过本轮上限、下次再试的条数 */
        readonly skipped: number;
        /** 采纳判据用的降幅下限 */
        readonly minGain: number;
      }
    | undefined;
  /** 候选搜索读数（`--search`）；缺席 = 没开（first-acceptable 老行为） */
  readonly search?: SearchFacts | undefined;
}
