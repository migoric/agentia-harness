/**
 * 在线闭环的公共类型：运行记录、阶段、依赖口子与接口。
 *
 * 闭环是「把操作台各块串成一条线」的实体：
 *   基线评测（eval）→ RSI 轮次（rsi）→ 待批（approval）→ 采纳后验证评测（eval）→ 下一轮
 * 每次状态变化都落 `.workspace/platform/loop-runs/<id>.json`，重启后历史可查；重启时
 * 仍处于 running / awaiting_approval 的运行会被标成 interrupted（不自动续跑）。
 */
import type { HarnessConfig } from '../../config/index.js';
import type { LoopParams } from './loop-params.js';

export type LoopStatus = 'running' | 'awaiting_approval' | 'done';

export type LoopStopReason =
  | 'max_rounds'
  | 'budget'
  | 'no_progress'
  | 'no_failures'
  | 'engineering_only'
  | 'shrink_stalled'
  | 'approval_rejected'
  | 'rolled_back'
  | 'cancelled'
  | 'server_closed'
  | 'error'
  | 'interrupted';

export type StageKind = 'baseline' | 'rsi' | 'approval' | 'verify' | 'rollback' | 'note';
export type StageStatus = 'ok' | 'failed' | 'waiting' | 'info';

export interface LoopStage {
  readonly at: string;
  readonly round: number;
  readonly kind: StageKind;
  readonly status: StageStatus;
  readonly message: string;
  readonly jobId?: string | undefined;
  /** 评测报告文件名（`<id>.json`，落在 `.workspace/reports/`） */
  readonly report?: string | undefined;
  readonly cycleId?: string | undefined;
  readonly pendingIds?: readonly string[] | undefined;
  readonly passRate?: number | undefined;
  readonly deltaPassRate?: number | undefined;
  readonly deltaCostUsd?: number | undefined;
  readonly costUsd?: number | undefined;
  readonly accepted?: number | undefined;
  readonly rsiStopReason?: string | undefined;
}

export interface LoopRun {
  readonly id: string;
  readonly startedAt: string;
  readonly finishedAt?: string | undefined;
  readonly requestedBy: string;
  readonly status: LoopStatus;
  readonly stopReason?: LoopStopReason | undefined;
  readonly params: LoopParams;
  readonly rounds: number;
  readonly acceptedRounds: number;
  readonly costUsd: number;
  readonly costKnown: boolean;
  /** 最近一次全量评测报告（基线或采纳后验证）；用来算 delta */
  readonly baselineReport?: string | undefined;
  readonly pendingIds?: readonly string[] | undefined;
  readonly stages: readonly LoopStage[];
  readonly lastError?: string | undefined;
}

export interface LoopStatusView {
  readonly active: boolean;
  /** 正在跑 / 等审批的运行；没有则最近一次 */
  readonly run: LoopRun | null;
  /** 最近若干次运行（新在前） */
  readonly runs: readonly LoopRun[];
}

export type ApprovalOutcome = 'accepted' | 'rejected';

/** 一个 job 步骤的终局读数（`error` 有值 = 执行失败；`ok` 业务结论看 summary） */
export interface StepResult {
  readonly jobId: string;
  readonly summary: Record<string, unknown>;
  readonly error?: { readonly code: string; readonly message: string } | undefined;
  readonly cancelled: boolean;
}

export interface LoopSteps {
  eval(params: Record<string, unknown>): Promise<StepResult>;
  rsi(params: Record<string, unknown>): Promise<StepResult>;
  /** 回滚最近一次采纳（采纳后验证回归时自动调用）；缺席 = 不支持自动回滚 */
  rollback?(params: Record<string, unknown>): Promise<StepResult>;
  /** 取消当前在跑的 job（停止闭环时用；已结束则忽略） */
  cancelCurrent(): void;
}

export type StepsFactory = (requestedBy: string) => LoopSteps;

export interface LoopDeps {
  readonly config: HarnessConfig;
  readonly steps: StepsFactory;
  readonly now?: (() => string) | undefined;
  readonly sleep?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
  /** 当前磁盘上的待批提案 id（由 jobs 之外的 approvals 目录读出） */
  readonly listPending?: (() => readonly string[]) | undefined;
  /** 每轮结束后通知调用方刷新进程资产快照（serve 传 refreshAssets） */
  readonly onChanged?: (() => void) | undefined;
}

export type WaitApproval = (
  pendingIds: readonly string[],
  signal: AbortSignal,
) => Promise<Record<string, ApprovalOutcome> | null>;

export interface LoopManager {
  status(): LoopStatusView;
  /** 按 id 找一条运行（含历史与当前）；没有返回 null */
  get(id: string): LoopRun | null;
  start(raw: Record<string, unknown>, requestedBy: string): LoopRun;
  stop(): LoopRun;
  /** 审批面（accept / reject）成功后调用：闭环在等这批 id 就推进 */
  approvalResolved(id: string, outcome: ApprovalOutcome): void;
  /** 服务关闭：中止在跑的闭环并等待收尾 */
  close(): Promise<void>;
}
