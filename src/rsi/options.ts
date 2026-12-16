/**
 * 一轮 RSI 的入参。
 *
 * 从 `loop.ts` 拆出来的理由只有一个：那个文件编排了五步、还要写清每步的失败语义，
 * 400 行守卫已经顶到头；而选项**只描述输入的形状**，不参与编排，整块搬走零风险。
 */

import type { ModelClient } from '@migor/agentia';
import type { AssetSet } from '../assets/types.js';
import type { HarnessConfig } from '../config/index.js';
import type { GateOptions } from '../evals/gate/gate.js';
import type { SuiteTuning } from '../evals/run/run.js';
import type { CaseRunner } from '../run/case-runner.js';
import type { CostMeter } from './budget/billing.js';
import type { KnobLevel } from './propose/knobs.js';
import type { Proposer } from './propose/propose.js';
import type { ShrinkPolicy } from './propose/shrink.js';
import type { StageHook } from './types.js';

export interface CycleOptions extends SuiteTuning {
  readonly config: HarnessConfig;
  readonly assets: AssetSet;
  readonly agent?: string | undefined;
  readonly client?: ModelClient | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly proposer: Proposer;
  readonly gateOptions?: GateOptions | undefined;
  /**
   * 允许的最高结构旋钮级别（`--knobs`，0~3）。缺省 0 = 只改正文与数值策略。
   *
   * 放在轮次选项而不是提案器构造参数里：`--rounds` / `--watch` / `rsi accept`
   * 三条路径都要拿到同一个数，否则同一份资产在不同入口上有不同的可改范围。
   */
  readonly knobLevel?: KnobLevel | undefined;
  /**
   * 达到哪一级结构改动要**人批**（`--require-approval`，缺省 L3）。
   *
   * 与 `knobLevel` 是两个方向：那个说「允许改到哪一级」，这个说「哪一级不许自动落盘」。
   * 过门但达到阈值的提案会写进 `.workspace/rsi/approvals/`，等
   * `rsi accept --pending <id>`；资产保持原样。
   */
  readonly requireApprovalLevel?: KnobLevel | undefined;
  /** 只验证不落盘（人审模式） */
  readonly dryRun?: boolean | undefined;
  /**
   * 关掉「留出集抓到的用例回流成 train」（`--no-promote`）。
   *
   * 为什么要留这个开关：回流会**改写 `evals/`**，而评测集是判定侧 —— 一个会自己
   * 改判定集的闭环值得让人有机会说「不」。缺省开着，因为它只增加约束（把一条
   * 留出用例挪进 train，之后每一条提案都得满足它），不会放宽任何断言。
   */
  readonly noPromoteHoldout?: boolean | undefined;
  /** 最多验证几个提案（超过的不跑评测，省成本） */
  readonly maxVerify?: number | undefined;
  /**
   * 候选搜索上限（`--search <n>`，1–6）：开启「多候选反思 + Pareto 前沿 + 合并」。
   *
   * 缺省不设 = 老行为（first-acceptable：第一条通过即赢家，其余候选不验证）。
   * 给了 n：候选池最多扩到 n 条、够格的候选都验完，同目标互补候选试合并，最后按
   * Pareto（通过率↑ / 成本↓）选赢家；仍然一轮只采纳一条（见 `cycle/candidate-search.ts`）。
   */
  readonly search?: number | undefined;
  /**
   * 成本上限（美元）。超了就提前收工并如实记进记录。
   *
   * 口径是**整次运行**，不是本轮：`--rounds` 连跑时上限只在整段运行上生效
   * （`priorSpentUsd` 把前几轮的花费累加进来）。每轮各自重置的话，
   * `--rounds 5 --max-cost 1` 会花掉 5 美元 —— 而配置里写的是一个数。
   *
   * 与 `maxVerify` 是两个维度：那个限制**次数**，这个限制**钱**。设了上限后，
   * 第一遍基线跑完就可能已经超了 —— 此时连提案都不必提，那一步也烧钱。
   */
  readonly maxCostUsd?: number | undefined;
  /**
   * token 上限（`--max-tokens`）。美元闸在读不出成本时是瞎的，这是那个死角里的兜底。
   *
   * 为什么需要它：`maxCostUsd` 只在成本**可信**时生效（模型不在价格表里 ⇒ 读数不可信），
   * 于是「给 DeepSeek 设 `--max-cost`」曾经什么也拦不住。token 数不查价格表，
   * 永远可信。口径同样是整次运行（`priorTokens` 累加）。
   *
   * 只设美元闸、又读不出成本 ⇒ 直接判 `blind` 停下（见 `budget.ts`），不允许静默放行。
   */
  readonly maxTokens?: number | undefined;
  /**
   * 本轮之前已经花掉的钱（`--rounds` 连续跑时由调用方累加）。
   *
   * 只影响预算闸与 `budget.spentUsd` 的口径；本轮 `costUsd` 仍然只算这一轮 ——
   * 把「这次花了多少」与「一共花了多少」混成一个数，看记录的人就无法判断
   * 「第 3 轮是不是特别贵」。
   */
  readonly priorSpentUsd?: number | undefined;
  /** 本轮之前已经用掉的 token（与 `priorSpentUsd` 同一条口径） */
  readonly priorTokens?: number | undefined;
  /**
   * 成本计量器（余额对账）。
   *
   * 三态，与 `historyConsulted` 同一套写法：
   * - 缺省 ⇒ `runCycle` 自己开一个（端点支持余额查询时才有，见 `run/balance.ts`）；
   * - `null` ⇒ 明确不用（测试、离线、或用户不想要这次网络往返）；
   * - 给了对象 ⇒ 用调用方的（`--rounds` 想跨轮共用一个窗口时）。
   *
   * 为什么默认自动开而不是让 CLI 传：**真正需要它的人不会去配它** —— 模型没定价、
   * 用户设了 `--max-cost`，他并不知道自己的闸是瞎的。而端点是 DeepSeek 时开一个
   * 余额窗口的成本只是一次 GET。
   */
  readonly meter?: CostMeter | null | undefined;
  /**
   * 采纳成功后把**新的资产集**交回调用方。
   *
   * 为什么不从 `CycleReport` 里带出来：报告要 JSON 落盘，`AssetSet` 是内存对象
   * （含每个资产的正文字节）。也不让调用方重新 `discoverAssets` 一遍：那等于让
   * 调用方替实现兜底，而且多一轮磁盘扫描。回调是最小接口。
   */
  readonly onAcceptedAssets?: ((assets: AssetSet) => void | Promise<void>) | undefined;
  /**
   * 净简化配额的阈值。缺省：每 5 条改动 / 累计成本涨 50% 就要求一轮只许删与合并。
   *
   * 放在选项里而不是配置里，理由是它属于**调度**而不是工程事实：同一套资产，
   * CI 里想更激进（every: 2）时不必改仓库里的文件。缺省值就是推荐值。
   */
  readonly shrinkPolicy?: ShrinkPolicy | undefined;
  /**
   * 消融对照（`--ablate`）：对基线里**被调用过**的每个技能提一条「整份退役」提案
   * （机械提案，不走模型；规则与判据在 `ablate.ts`）。简化轮不做 —— 那一轮只许删与
   * 合并，消融回答的是另一个问题。
   */
  readonly ablate?: boolean | undefined;
  /** 消融采纳的降幅下限（成本或 token 代理，缺省 `DEFAULT_ABLATE_GAIN`） */
  readonly ablateMinGain?: number | undefined;
  /** 本轮最多验证几条消融提案（缺省 1；不占 `maxVerify` —— 两者管的不是一回事） */
  readonly maxAblate?: number | undefined;
  /**
   * 远程 stage 钩子（本地不传）。给了它就把候选写到远端服务读的文件里再跑。
   *
   * 与 `runner` 必须成对出现：只给 stage 不给 runner，等于把候选搬上台却仍然跑本地；
   * 只给 runner 不给 stage，等于远程跑的是**旧提示词**（那正是这条路以前结构性无效的原因）。
   * 两者的配对由 CLI 保证，这里不做二次校验 —— 但注释写清楚，免得有人只接一半。
   */
  readonly stage?: StageHook | undefined;
  readonly runner?: CaseRunner | undefined;
  /**
   * 这个目标能不能被「真正验证」—— 不传 = 都能（本地跑）。
   *
   * 远程模式传「`remote.prompts` 里有映射」：服务只有一份活提示词，改一个没有文件映射的
   * 目标等于**验证一份远端不会读的提示词**，通过率再好看也是假的。拒绝要发生在花钱之前，
   * 所以它是一道提案过滤器，而不是 stage 阶段的报错（那时评测已经跑完了）。
   */
  readonly allowedTargets?: ((target: string) => boolean) | undefined;
}
