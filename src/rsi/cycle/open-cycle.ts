/**
 * 「开一轮」—— 开账、读历史、跑基线 —— 从 `loop.ts` 搬出来（单函数 200 行守卫）。
 *
 * 这一段之所以能独立：它**不含任何判定**。判定（要不要收工、采纳谁、拒谁）仍在
 * `loop.ts` 与各自的模块里；这里只做顺序，而那个顺序恰好有三条硬约束：
 *
 * 1. **先读教训、再跑基线**。账本坏了（半截 cycle JSON）要在花掉一遍评测钱**之前**
 *    炸；读失败也绝不能降级成「没有历史」—— 那正好是「提案器重复试同一个坏方向」
 *    的成因，而它看起来完全正常。
 * 2. **基线与候选必须是同一个 runner**。漏了的后果是实测到过的：远程模式下基线跑在
 *    本地、候选跑在服务上，于是一个本地模型与一个远程服务的成绩被放进同一个门里比较，
 *    而报告里看起来完全正常（`model` 字段还都是各自报的）。归因也会失真。
 * 3. **余额窗口开在「一轮」上**。放在 CLI，`--rounds` 得在循环里再开一次，`--watch`
 *    又是一处。拿不到余额就退回旧行为（估算 + `blind` 停机）：**退化路径必须是旧的
 *    正确行为**，不是新的错行为。
 */

import { splitReport } from '../../evals/report/split.js';
import { pickTuning, runSuite } from '../../evals/run/run.js';
import type { EvalReport } from '../../evals/types.js';
import { Spender } from '../budget/spender.js';
import type { CycleOptions } from '../options.js';
import { DEFAULT_SHRINK_POLICY, type ShrinkState, shrinkState } from '../propose/shrink.js';
import type { SuccessEntry } from '../propose/successes.js';
import { successesOf } from '../propose/successes.js';
import { makeCycleId } from '../record/cycles.js';
import { lessonsOf } from '../record/ledger.js';
import type { CycleReport, LessonEntry } from '../types.js';
import type { CycleSink } from './cycle-sink.js';
import { makeSink } from './cycle-sink.js';
import { type PriorAttempts, priorAttempts } from './prior-attempts.js';

export interface OpenedCycle {
  readonly cycleId: string;
  readonly dryRun: boolean;
  /** 这一轮唯一的账 —— 所有花钱阶段都记在它上面 */
  readonly spending: Spender;
  /** 轮次记录的出口（对账之后才求值那些数字） */
  readonly sink: CycleSink;
  readonly shrink: ShrinkState;
  /** `shrink` 的三态版本，直接进记录（`required: false` ≠ 「旧记录没这个字段」） */
  readonly shrinkFacts: NonNullable<CycleReport['shrink']>;
  readonly minReduction: number;
  readonly lessons: readonly LessonEntry[];
  readonly successes: readonly SuccessEntry[];
  /**
   * 同一份资产上**验过、没成**的补丁（逐字比对）。
   *
   * 与 lessons / successes 同一次读取、同样在花钱之前读：它的唯一用途是
   * 「别把这一轮唯一的验证额度花在已知答案上」，所以必须在验候选**之前**拿到。
   */
  readonly prior: PriorAttempts;
  /** 整份报告（审计要看到全部用例） */
  readonly fullBaseline: EvalReport;
  /** train 视图 —— 归因与候选排序只准看它 */
  readonly baseline: EvalReport;
  readonly holdoutBaseline: EvalReport | undefined;
  readonly trainCases: readonly string[];
}

/**
 * 开一轮：开账 → 算简化状态 → 读历史 → 跑完整基线 → 切 train / holdout 视图。
 *
 * 每一轮都要落一份记录（含 dryRun）—— 这是 RSI 可审计的唯一物理依据。写失败的策略是
 * **让整轮失败**：一个「跑了但没记录」的 RSI 轮次比不跑更糟，因为它动过（或差点动过）
 * 资产，事后却无从复盘。
 */
export async function openCycle(opts: CycleOptions): Promise<OpenedCycle> {
  const cycleId = makeCycleId();
  const dryRun = opts.dryRun === true;

  // 成本账只有一个家（`Spender` → `Budget`）：`spent +=` / `costKnown &&` /
  // `budgetStopped` 曾在这个函数里各写四遍，新增一个花钱阶段就要同步改四处 ——
  // 漏一处的症状是**闸静默偏低**，不报错、只是多花钱。`--rounds` 的上限是整次运行
  // 的（prior 由调用方累加）。
  const spending = await Spender.open(opts.config, {
    ...(opts.maxCostUsd !== undefined ? { limitUsd: opts.maxCostUsd } : {}),
    ...(opts.maxTokens !== undefined ? { limitTokens: opts.maxTokens } : {}),
    ...(opts.priorSpentUsd !== undefined ? { priorUsd: opts.priorSpentUsd } : {}),
    ...(opts.priorTokens !== undefined ? { priorTokens: opts.priorTokens } : {}),
    ...(opts.meter !== undefined ? { meter: opts.meter } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
  });
  const sink = makeSink(opts.config, cycleId, spending);

  /**
   * 这一轮是普通的「修失败」轮，还是**简化轮**。
   *
   * 在花钱之前算：它决定「这一轮允许改什么」，而这件事必须在提案之前定下来 ——
   * 提完案再筛，等于让模型先用一次调用去写一份注定被丢弃的稿子。
   *
   * 状态从历史现算（`shrink.ts`），不落游标：`cycles/*.json` 已经是采纳与门结论的
   * 唯一真相，再加一个"当前是不是简化轮"的文件，就多了一处会与历史不一致的东西。
   */
  const shrink = shrinkState(opts.config, opts.shrinkPolicy);
  const minReduction = opts.shrinkPolicy?.minReduction ?? DEFAULT_SHRINK_POLICY.minReduction;
  // 三态口径：`required: false` 是「算过、这轮不用简化」，与「旧记录没有这个字段」不同
  const shrinkFacts: NonNullable<CycleReport['shrink']> = {
    required: shrink.required,
    ...(shrink.reason !== undefined ? { reason: shrink.reason } : {}),
    sinceShrink: shrink.sinceShrink,
    growth: shrink.growth,
    basis: shrink.basis,
    costRejects: shrink.costRejects,
  };

  // 先读教训、再跑基线。顺序有代价含义：账本坏了（半截 cycle JSON）要在花掉一遍
  // 评测钱**之前**炸；读失败也绝不能降级成「没有历史」——那正好是「提案器重复
  // 试同一个坏方向」的成因，而它看起来完全正常。
  const lessons = lessonsOf(opts.config);
  // 正向那一半（A3）：这个工程里成立过的改动。与教训同一次读取、同样在花钱之前 ——
  // 账本坏了要在跑评测**之前**炸，而不是等提完案才发现
  const successes = successesOf(opts.config);
  // 同一份资产上验过的补丁（跨轮去重）。读它排在跑基线之前，理由与上面两条相同：
  // 它是一次「别花钱」的判断，读到坏记录也要在评测钱花掉之前炸
  const prior = priorAttempts(opts.config, opts.assets.fingerprint);

  const fullBaseline = await runSuite({
    config: opts.config,
    assets: opts.assets,
    // **必须与候选同一个 runner**（理由见文件头第 2 条）。
    // 基线不需要 `stage`：它用的就是当前资产，而预检已经保证远端跑的就是这一份。
    ...(opts.runner !== undefined ? { runner: opts.runner } : {}),
    ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
    ...(opts.client !== undefined ? { client: opts.client } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    ...pickTuning(opts),
  });
  const views = splitReport(fullBaseline);

  await spending.charge(fullBaseline.costUsd, fullBaseline.costKnown, fullBaseline.tokens);

  return {
    cycleId,
    dryRun,
    spending,
    sink,
    shrink,
    shrinkFacts,
    minReduction,
    lessons,
    successes,
    prior,
    fullBaseline,
    baseline: views.train,
    holdoutBaseline: views.holdout,
    trainCases: views.trainCases,
  };
}
