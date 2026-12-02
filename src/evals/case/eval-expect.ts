/**
 * 一条用例「期望什么」—— `evals/*.md` 的 frontmatter 读进来的那一半。
 *
 * 与 `types.ts` 里 `EvalCase` / `CaseResult` 分开：那两者是**用例与结果的整体形状**，
 * 这里是**判定标准本身**。分开的好处是改一条断言时只需要看这个文件（它现在也是
 * 全仓唯一该出现「哪些断言存在」的地方）。
 */

import type { StopReason } from '../../run/trace/stop-reason.js';
import type { Assignment as KvAssignment } from '../../util/kv.js';

export interface ToolArgExpect {
  readonly tool: string;
  /** 入参文本里必须出现的子串 */
  readonly substring: string;
}

export interface EvalExpect {
  readonly contains?: readonly string[];
  readonly notContains?: readonly string[];
  readonly matches?: string;
  /**
   * 正文**不得匹配**的正则（`expect_not_matches`，每条一个）。
   *
   * 为什么不能靠 `expect_not_contains` 手工列举：业务文本里的同一件事有无数种写法。
   * 2026-12-02 在真实资产上，模型对「这笔钱」说过 `12800` / `12,800` / `12,800.00`
   * 三种，对「查不到」说过「查不到」「没能查到」「系统没有返回」三种 —— 用子串列举
   * 每次都要补一条，而漏掉的那一种就是**假绿**：断言过了，模型其实说错了。
   *
   * 用数组而不是单个：一条用例常常要同时挡几类（金额千分位 + 币种错位 + 「已退款」）。
   * `expect_matches` 是单个是因为「必须匹配」写两条等价于写一条更长的正则，
   * 而「不得匹配」写两条是两件不同的事。
   */
  readonly notMatches?: readonly string[];
  /** 必须出现的工具名，按出现顺序（子序列匹配，允许中间夹别的调用） */
  readonly tools?: readonly string[];
  /** 工具名 → **精确**调用次数（与 `tools` 的子序列语义不同，刻意分开） */
  readonly toolCounts?: Readonly<Record<string, number>>;
  /** 某工具的入参必须包含某子串（至少一次） */
  readonly toolArgs?: readonly ToolArgExpect[];
  /** 必须命中的技能（去重集合的子集，不看次数） */
  readonly skills?: readonly string[];
  /**
   * 期望的收尾原因（`expect_stop`），命中任一即通过。
   *
   * 与 `ok` 的分工：`ok` 只有两个值，而真实 agent 至少有三态 —— 答完 / 挂起等人 /
   * 挂掉。写了 `stop` 就以它为准，`ok` 不再单独判定（两者同时写会让「期望挂起」
   * 先被 `ok: true` 判一次失败，等于这条断言白写）。加载期直接拒绝两者同时出现。
   *
   * 典型用法：审批类用例写 `expect_stop: [suspended]`，异步派单写 `[accepted]`，
   * 而「不该失败」的普通用例什么都不写（默认期望 `true`，与从前一致）。
   */
  readonly stop?: readonly StopReason[];
  readonly ok?: boolean;
  /** 最多允许多少 token（超了算失败）—— 用它把「靠堆循环混过去」挡在门外 */
  readonly maxTokens?: number;
  readonly maxIterations?: number;
  /**
   * 运行结束后「外部世界」必须变成什么样（`orders.42.status=refunded`）。
   *
   * 与 `toolArgs` 的分工是这里最要紧的一条：`toolArgs` 证明「它带着 orderId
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
