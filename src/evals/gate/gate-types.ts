/**
 * 回归门的**结论形状**与**入参**。
 *
 * 从 `gate.ts` 拆出来的理由不是好看：那个文件已经顶到 400 行守卫，而这两块是
 * 「门输出什么、能调什么」的契约 —— 它跟着**报告格式**演化，门的判定逻辑跟着
 * **判据**演化，两者改动的时机不同。`gate.ts` 原样 re-export，导入面不变。
 */

/**
 * 回归门 —— RSI 唯一的「否决权」。
 *
 * 判定**不是**一个加权总分。加权总分是最容易自欺的东西：把通过率 0.95→0.96 和
 * token 涨 40% 加权在一起，权重随手一调就能让任何结论成立。这里用**字典序 +
 * 硬否决**，每一条都能用一句人话解释：
 *
 * | 条件 | 结论 | 一句话 |
 * |---|---|---|
 * | 有「基线过、候选挂」的用例 | 否决 | 你改坏了一个原来能过的 |
 * | 通过率下降 | 否决 | 整体退步 |
 * | 通过率没升，成本还涨超阈值 | 否决 | 没变好还更贵 |
 * | 通过率没升、成本不可比，token 涨超阈值 | 否决 | 同上，用代理指标判 |
 * | 其余 | 通过 | 变好，或同等好且没更贵 |
 *
 * 判「更贵」优先用**成本**，两边都有读数时不再看 token：token 只对同一个模型
 * 可比，而 RSI 的提案里出现「换模型」是完全合法的。成本不可比（未定价模型 /
 * 脚本客户端）才退回 token —— 那是代理指标，方向一致但精度差。
 *
 * 两个刻意的宽容：
 * - 通过率提升时，token 涨多少都放行（只记录）。用预算换能力是合理交易，把上限定死
 *   会让所有「更努力」的改动一律被拒，那 RSI 就只能学会偷懒。
 * - 同名用例集合不同时（新用例/删用例），只比较**交集**的回归，别拿新用例的失败
 *   去否决一个提议 —— 那是评测集自己的问题，不是提案的。
 *
 * 但「只比交集」不等于「静默地比一部分」：用例集变了本身要作为**独立结论**报出来
 * （`case_set_changed`），因为此时两份报告的通过率分母不同，`passRate` 的高低根本不是
 * 同一件事。此前这一步缺失，表现为「加了一条用例 ⇒ 通过率下降 ⇒ 否决」，理由写着
 * 「整体退步」，而真相是基线过期了 —— 结论对、归因错，人照着修会去改提示词。
 * 想比还是能比（`allowCaseSetChange`），只是结论里必须带着这个前提。
 */
export interface GateOptions {
  /** 显著性水平（单侧，缺省 0.05）；调用方做多重比较时自行折算后传入 */
  readonly alpha?: number;
  /**
   * 业务域切片（`tags`）退步是否参与否决（缺省参与）。
   *
   * 只有「切片 ≥ sliceMinCases 条、配对检验显著、且过了 Bonferroni 校正」才否决；
   * 不想启用时显式传 `false`（详见 `slices.ts`）。
   */
  readonly sliceGate?: boolean;
  /** 切片参与判据的最少用例数（缺省 5，硬下限 2） */
  readonly sliceMinCases?: number;
  /** 通过率不变时，允许的 token 增幅（0.1 = 10%） */
  readonly maxTokenGrowth?: number;
  /** 通过率不变时，允许的成本增幅（缺省与 token 同值） */
  readonly maxCostGrowth?: number;
  /**
   * 允许用例集不同（只比交集，不否决）。
   *
   * 缺省 false：默认拒绝 —— 拿过期的基线比出来的「变好/变差」没有依据。
   * CI 里比对两份历史报告时若确实改过评测集，显式开这个口子，等于声明
   * 「我知道分子分母变了，只看交集」。
   */
  readonly allowCaseSetChange?: boolean;
  /**
   * 已知会抖的用例名（来自 `history.flakyCases`）。缺席 = 不带历史，行为与以前一致。
   *
   * 只影响「原本通过的用例变失败」这一条：若变失败的全是这类用例，降级为
   * `case_regression_flaky`（不否决）；只要有一条是稳的，照旧否决。
   */
  readonly flaky?: ReadonlySet<string> | undefined;
}

export interface GateResult {
  readonly ok: boolean;
  readonly code:
    | 'pass'
    | 'case_set_changed'
    /**
     * 有一边的报告是**被预算截断的**（`skipped > 0`）：只跑了一部分用例。
     *
     * 与 `case_set_changed` 分开，因为下一步相反：那一条要「重跑基线」，这一条要
     * 「加预算（或缩小 `--only`）」。混成一个 code，人会照着 `case_set_changed` 的
     * 提示去重跑一份同样会被截断的基线，然后困惑为什么还是这个结论。
     */
    | 'incomplete'
    | 'case_regression'
    /**
     * 变失败的用例**全部**是历史上忽过忽挂的（见 `GateOptions.flaky`）。
     *
     * `ok: true` 但仍然是独立一个 code：它的意思是「看见了一次失败，但不该据此
     * 判断退步」。与 `pass` 的区别是下一步 —— 该做的是让这些用例稳定下来。
     */
    | 'case_regression_flaky'
    | 'pass_rate_dropped'
    /**
     * 通过率降了，但在重复采样下**没到显著**（单侧 Fisher 精确检验 p ≥ 0.05），或采样量
     * 本身低于判显著的下限（见 `MIN_SIGNIFICANCE_SAMPLES`）。
     *
     * 单独一个 code 而不是并进 `pass`：`pass` 的意思是「没看出问题」，这个的意思是
     * 「看出了一个下降，但当前的采样量不足以支持结论」。两者的下一步不同 ——
     * 后者该做的是**增加用例数**（N），而不是加大 `--repeat`（R）：两者对标准误的贡献
     * 相同，但只有 N 扩大覆盖。`reason` 里带着这份设计的分辨率与所需用例数，那两个
     * 数就是这一步的依据（见 `power.ts`）。
     */
    | 'pass_rate_dropped_not_significant'
    /**
     * 全局没退步，但某个业务域切片（`tags`）在配对检验下显著下降，且过了
     * 多重比较校正（Bonferroni）。切片的病会被全局平均掉，所以单列一个否决。
     */
    | 'slice_regression'
    | 'cost_regression'
    | 'token_regression'
    /**
     * 通过率没变，成本/token 的点估计涨超阈值，但配对 bootstrap 不显著
     * （< 3 条用例不做 bootstrap，仍按点估计否决）。`ok: true` 但单独成 code：
     * 下一步是「加用例再看」，不是「当它没发生」。
     */
    | 'cost_regression_not_significant'
    | 'token_regression_not_significant'
    | 'not_comparable';
  readonly reason: string;
  /** 由过变挂的用例名 */
  readonly regressedCases: readonly string[];
  /** 触发 `slice_regression` 的业务域标签；其它结论里缺席 */
  readonly sliceRegressions?: readonly string[] | undefined;
  /** 由挂变过的用例名（提案的真实价值在此） */
  readonly fixedCases: readonly string[];
  readonly passRateDelta: number;
  readonly tokenDelta: number;
  /**
   * 成本增幅；`undefined` = 两边至少一边没有成本读数（未定价模型 / 脚本客户端）。
   *
   * 读法很重要：`undefined` 不是「没涨」，是「不知道」。这时才退回 token 判据 ——
   * token 只是成本的代理，而对同一模型同一个提示词，两者的方向总是一致的，
   * 所以「退回去」不会得出相反结论，只是精度差一些。
   */
  readonly costDelta: number | undefined;
  /** 用来判「没变好还更贵」的究竟是哪一个 —— 结论可复核的前提 */
  readonly costBasis: 'cost' | 'tokens';
  /**
   * 基线/候选的资产指纹相同 —— 说明这次比对**没有改动任何资产**，结论只反映
   * 模型采样的随机性。调用方见到 true 应该重跑而不是下结论。
   */
  readonly sameAssets: boolean;
  /**
   * 两边跑的是同一份用例集（名字、任务、断言、分组全同）。
   *
   * 判据优先用 `caseFingerprint`（能抓到「名字没变、断言改了」），两边都没这个字段
   * 的老报告退化成「名字集合相同」。**退化的判据会漏掉断言改动**，所以 `undefined`
   * 表示「无法确认」，它与 `true` 不是一回事。
   */
  readonly sameCaseSet: boolean | undefined;
  /** 只在基线里有的用例名（基线过期，或候选用了 `--only`） */
  readonly onlyInBaseline: readonly string[];
  /** 只在候选里有的用例名（新加的用例；它进不了交集的通过率） */
  readonly onlyInCandidate: readonly string[];
  /**
   * 两边模型相同。`undefined` = 至少一边没记（老报告）。
   *
   * 判据是**集合**而不是单值：配了 fallback 链之后，一次 run 内部就可能换模型。
   * 单值判据在那种情况下会得出「两边都是 A ⇒ 可比」的假结论，而实际候选降级过、
   * 基线没降级 —— 通过率差异被读成 agent 的进退步。
   *
   * 不据此否决：跨模型对比是合法实验（「换个便宜模型还过不过」）。但**成本/通过率
   * 的增减必须带着它读** —— 换模型后 token 与单价的基准都变了。
   */
  readonly sameModel: boolean | undefined;
  /**
   * 模型事实的附注（集合不同 / 发生过降级），已并入 `reason`；没有可说的就是
   * `undefined`。单独留一个字段是为了让调用方不必去解析 `reason` 的字符串。
   *
   * 可选**只为兼容手写的 `GateResult` 夹具**（测试里那几份）。真实结论一律由
   * `gate()` 产出，它总会显式写这个键 —— 缺席意味着「不是 gate 算的」。
   */
  readonly modelNote?: string | undefined;
  /** 两边 agent 相同（`name@version`）。不同则比的根本不是同一个 agent */
  readonly sameAgent: boolean;
  /**
   * 样本级下滑、但**没过半判定所以布尔没翻**的用例名（`--repeat ≥ 2` 时才有）。
   *
   * 存在的理由：硬否决按 `passed`（过半）判，于是「3 次全过 → 3 次过 2 次」这类
   * 退化不会进 `regressedCases`，而它在汇总通过率里只有 2pt —— 直接被平均掉，
   * 报告读起来像什么都没发生。这里把它单列出来，只**提示**不否决：单次采样不足
   * 以判退步，但「哪几条开始松了」是下一轮该先看的东西。
   *
   * 与 `case_regression` 互斥：布尔已经翻了的进 `regressedCases`，不再重复计数。
   *
   * 可选**只为兼容手写的 `GateResult` 夹具**（与 `modelNote` 同一条理由）：
   * `gate()` 产出的结论里它总是存在，缺席意味着「不是 gate 算的」。
   */
  readonly sampleRegressions?: readonly string[] | undefined;
  /**
   * 变失败的用例落在哪些业务域（`tags` 计数），如「物流(2)、售后(1)」。没有标签 /
   * 没有回归时缺席。
   *
   * 只进 `reason`，**不参与判定**：分片级否决在小样本上会疯狂假阳性（一个域常常
   * 只有 3~5 条用例，掉 1 条就是 -20pt）。这里要解决的是**归因**——同样一句
   * 「3 条用例变失败」，「3 条都在物流」和「散在三个域」是两种不同的病，
   * 而后者往往说明是模型的通用能力变了，不是某个业务域的知识有问题。
   */
  readonly tagImpact?: string | undefined;
}
