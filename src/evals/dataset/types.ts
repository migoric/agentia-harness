/**
 * 数据集运行时产物的形状：一次「按行采集」的结果（`.workspace/datasets/<name>/runs/`）
 * 与人工 pass/fail 标注（`.workspace/datasets/<name>/labels/`）。
 *
 * 采集结果与标注**分开两个文件**：采集器每跑完一行就整份重写 run 文件（进度可见），
 * 标注是人随时保存的 —— 写在同一个文件里，两边互相覆盖只是时间问题。
 */
export interface DatasetRunParams {
  /** 只采集这些行（按行主键）。缺席 = 数据集全部行 */
  readonly only?: readonly string[] | undefined;
  readonly concurrency?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly retries?: number | undefined;
  readonly agent?: string | undefined;
}

/** 行的采集状态：ok = agent 正常收尾；failed = 抛错/超时；cancelled = 取消时没跑完 */
export type DatasetRowStatus = 'ok' | 'failed' | 'cancelled';

export interface DatasetRowResult {
  readonly key: string;
  /** 这一行实际发出去的任务（数据集 task 模板按行渲染后的文本） */
  readonly task: string;
  readonly status: DatasetRowStatus;
  /** agent 是否正常收尾（`RunOutcome.ok`）；与人工标注的 pass/fail 是两件事 */
  readonly ok: boolean;
  readonly stopReason: string;
  /** 采集到的最终文本（非正常收尾时为空串） */
  readonly output: string;
  /** 本次运行的 traceId（落 trace 后可按它回查链路） */
  readonly traceId?: string | undefined;
  readonly tokens: number;
  readonly costUsd?: number | undefined;
  readonly costKnown: boolean;
  readonly durationMs: number;
  readonly iterations: number;
  readonly error?: string | undefined;
}

export type DatasetRunStatus = 'running' | 'done' | 'cancelled' | 'failed';
export type DatasetStopReason = 'completed' | 'cancelled' | 'error';

export interface DatasetRun {
  readonly id: string;
  readonly dataset: string;
  readonly createdAt: string;
  readonly finishedAt?: string | undefined;
  readonly requestedBy: string;
  readonly status: DatasetRunStatus;
  /** 由 web 任务启动时关联的 job id（取消 / 跳任务页） */
  readonly jobId?: string | undefined;
  readonly stopReason?: DatasetStopReason | undefined;
  readonly error?: string | undefined;
  readonly params: DatasetRunParams;
  /** 采集时的数据集指纹（task + 列 + 行）；数据改了就是另一次采集 */
  readonly datasetFingerprint: string;
  readonly assetFingerprint: string;
  /** 计划采集的行主键（按数据集行序） */
  readonly rowKeys: readonly string[];
  /** 已完成（或取消时落定）的行结果 */
  readonly rows: readonly DatasetRowResult[];
}

export type LabelVerdict = 'pass' | 'fail' | 'unlabeled';

export interface RowLabel {
  readonly verdict: LabelVerdict;
  readonly note?: string | undefined;
  readonly by: string;
  readonly at: string;
}

export interface DatasetLabels {
  readonly dataset: string;
  readonly runId: string;
  readonly labels: Readonly<Record<string, RowLabel>>;
  readonly updatedAt: string;
}

/** 一次标注请求里的一条改动：`note: null` 表示清掉备注 */
export interface LabelChange {
  readonly key: string;
  readonly verdict: LabelVerdict;
  readonly note?: string | null | undefined;
}

export interface LabelsView {
  readonly labels: Readonly<Record<string, RowLabel>>;
  /** 空串 = 还没有标注文件（首次保存不校验）；否则必须与当前文件一致 */
  readonly fingerprint: string;
}
