/**
 * 基准跑分（benchmark）的形状：一套冻结用例 × 多臂同台（不同模型 / 不同 agent）。
 *
 * 与 `eval` / `compare` 的分工：
 * - `eval` 回答「这一版资产过没过」；`compare` 回答「两份报告之间谁翻面了」；
 * - `bench` 回答「同一套用例上，这几个候选谁更强」。它**不写资产**、不参与 RSI 的
 *   写权限，只是把一个 runSuite 的跑分按 arm 摆成可比较的排行榜。
 *
 * 所有字段写进 `.workspace/benchmarks/<id>.json`，看板 `#/benchmark` 只读同一份记录。
 */
export interface BenchParams {
  /** 候选模型名（每个一个 arm）。缺席 = 用工程配置里的模型 */
  readonly models?: readonly string[] | undefined;
  /** 候选 agent 名（每个一个 arm；与 models 交叉）。缺席 = 用默认 agent */
  readonly agents?: readonly string[] | undefined;
  /** 单个默认 agent（CLI 全局 `--agent` 或 web 表单）：与 agents 只能给一个 */
  readonly agent?: string | undefined;
  /** 只跑这些用例（按名）。缺席 = evals/ 全集 */
  readonly only?: readonly string[] | undefined;
  readonly repeat?: number | undefined;
  readonly concurrency?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly retries?: number | undefined;
  /** 判官模型名。**必须是显式模型名**：各 arm 自评会让比较失去意义 */
  readonly judge?: string | undefined;
}

export interface BenchArmSpec {
  readonly id: string;
  readonly label: string;
  /** 覆盖 `config.model`；缺席 = 跟工程配置 */
  readonly model?: string | undefined;
  /** 覆盖 `--agent`；缺席 = 跟默认 agent */
  readonly agent?: string | undefined;
}

export interface BenchCaseCell {
  readonly name: string;
  readonly passed: boolean;
  readonly samples?: number | undefined;
  readonly passedSamples?: number | undefined;
  readonly durationMs: number;
  readonly tokens: number;
  readonly costUsd?: number | undefined;
  readonly tags?: readonly string[] | undefined;
}

export interface BenchTagSlice {
  readonly tag: string;
  readonly total: number;
  readonly passed: number;
  readonly passRate: number;
}

export type BenchArmStatus = 'ok' | 'failed' | 'cancelled';

export interface BenchArmResult {
  readonly id: string;
  readonly label: string;
  /** 这一臂实际生效的模型（报告里的 `model`；失败臂退到 spec） */
  readonly model: string;
  readonly agent: string;
  readonly status: BenchArmStatus;
  /** 这一臂的评测报告文件名（落在 `.workspace/reports/`，可点进报告详情） */
  readonly report?: string | undefined;
  readonly error?: string | undefined;
  readonly total: number;
  readonly passed: number;
  readonly passRate: number;
  readonly passRateLow?: number | undefined;
  readonly passRateHigh?: number | undefined;
  readonly costUsd: number;
  readonly costKnown: boolean;
  readonly tokens: number;
  readonly p50Ms?: number | undefined;
  readonly p95Ms?: number | undefined;
  readonly maxMs?: number | undefined;
  readonly cases: readonly BenchCaseCell[];
  readonly tags?: readonly BenchTagSlice[] | undefined;
}

export type BenchStatus = 'running' | 'done' | 'cancelled' | 'failed';
export type BenchStopReason = 'completed' | 'cancelled' | 'error';

export interface BenchRun {
  readonly id: string;
  readonly createdAt: string;
  readonly finishedAt?: string | undefined;
  readonly requestedBy: string;
  readonly status: BenchStatus;
  /** 由 web 任务启动时关联的 job id（用来取消 / 关联任务页） */
  readonly jobId?: string | undefined;
  readonly stopReason?: BenchStopReason | undefined;
  readonly error?: string | undefined;
  readonly params: BenchParams;
  /** 冻结的用例集指纹（与 `EvalReport.caseFingerprint` 同一算法） */
  readonly caseFingerprint: string;
  readonly assetFingerprint: string;
  /** 冻结的用例名单（按名排序） */
  readonly cases: readonly string[];
  readonly arms: readonly BenchArmSpec[];
  readonly results: readonly BenchArmResult[];
  /** 通过率最高（同率比成本、再比 p95）的 arm id */
  readonly bestArm?: string | undefined;
}

/** 一次跑分最多几个 arm：3 模型 × 2 agent 已经足够；无上限会被一次表单点出几十个花钱任务 */
export const MAX_BENCH_ARMS = 12;
