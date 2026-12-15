/** 数据集页的共用类型与展示小件（列表 / 详情 / 采集运行共用） */
import { money, tok, when } from '../format.js';
import { html } from '../html.js';
import { navigate } from '../router.js';
import { Pill, type PillProps, Table } from '../ui.js';

export interface DatasetSummary {
  readonly name: string;
  readonly description?: string;
  readonly task: string;
  readonly columns: readonly string[];
  readonly rowCount: number;
  readonly fingerprint: string;
  readonly dir: string;
  readonly path: string;
  readonly rowsPath: string;
}

export interface DatasetDetailData extends DatasetSummary {
  readonly notes?: string;
  readonly rows: readonly {
    readonly key: string;
    readonly cells: Readonly<Record<string, string>>;
  }[];
}

export interface DatasetRunParamsView {
  readonly only?: readonly string[];
  readonly concurrency?: number;
  readonly timeoutMs?: number;
  readonly retries?: number;
  readonly agent?: string;
}

export type DatasetRowStatus = 'ok' | 'failed' | 'cancelled';

export interface DatasetRowResult {
  readonly key: string;
  readonly task: string;
  readonly status: DatasetRowStatus;
  readonly ok: boolean;
  readonly stopReason: string;
  readonly output: string;
  readonly traceId?: string;
  readonly tokens: number;
  readonly costUsd?: number;
  readonly costKnown: boolean;
  readonly durationMs: number;
  readonly iterations: number;
  readonly error?: string;
}

export interface DatasetRun {
  readonly id: string;
  readonly dataset: string;
  readonly createdAt: string;
  readonly finishedAt?: string;
  readonly requestedBy: string;
  readonly status: 'running' | 'done' | 'cancelled' | 'failed';
  readonly jobId?: string;
  readonly stopReason?: string;
  readonly error?: string;
  readonly params: DatasetRunParamsView;
  readonly datasetFingerprint: string;
  readonly assetFingerprint: string;
  readonly rowKeys: readonly string[];
  readonly rows: readonly DatasetRowResult[];
}

export type LabelVerdict = 'pass' | 'fail' | 'unlabeled';

export interface RowLabel {
  readonly verdict: LabelVerdict;
  readonly note?: string;
  readonly by: string;
  readonly at: string;
}

export interface LabelsView {
  readonly labels: Readonly<Record<string, RowLabel>>;
  readonly fingerprint: string;
}

export interface InvalidFile {
  readonly name: string;
  readonly reason: string;
}

export interface DatasetListResponse {
  readonly datasets: readonly DatasetSummary[];
  readonly invalid: readonly InvalidFile[];
  readonly runs: readonly DatasetRun[];
  readonly invalidRuns: readonly InvalidFile[];
}

export interface DatasetDetailResponse {
  readonly dataset: DatasetDetailData;
  readonly source: { readonly fingerprint: string; readonly rowsText: string };
  readonly cases: readonly string[];
  readonly runs: readonly DatasetRun[];
  readonly invalidRuns: readonly InvalidFile[];
}

export interface DatasetRunResponse {
  readonly run: DatasetRun;
  readonly labels: LabelsView;
}

export const RUN_STATUS_LABEL: Readonly<Record<string, string>> = {
  running: '采集中',
  done: '已完成',
  cancelled: '已取消',
  failed: '失败',
};

export const RUN_STATUS_KIND: Readonly<Record<string, PillProps['kind']>> = {
  running: 'warn',
  done: 'ok',
  cancelled: '',
  failed: 'bad',
};

export const STOP_LABEL: Readonly<Record<string, string>> = {
  completed: '跑完',
  cancelled: '已取消',
  error: '出错',
};

export const ROW_STATUS_LABEL: Readonly<Record<string, string>> = {
  ok: '正常收尾',
  failed: '失败',
  cancelled: '已取消',
};

export const ROW_STATUS_KIND: Readonly<Record<string, PillProps['kind']>> = {
  ok: 'ok',
  failed: 'bad',
  cancelled: '',
};

export const VERDICT_LABEL: Readonly<Record<string, string>> = {
  pass: '通过',
  fail: '不通过',
  unlabeled: '未标注',
};

export const VERDICT_KIND: Readonly<Record<string, PillProps['kind']>> = {
  pass: 'ok',
  fail: 'bad',
  unlabeled: '',
};

export interface RunCounts {
  readonly ok: number;
  readonly failed: number;
  readonly cancelled: number;
}

export function runCounts(run: DatasetRun): RunCounts {
  return {
    ok: run.rows.filter((r) => r.status === 'ok').length,
    failed: run.rows.filter((r) => r.status === 'failed').length,
    cancelled: run.rows.filter((r) => r.status === 'cancelled').length,
  };
}

export function runCostText(run: DatasetRun): string {
  if (run.rows.length === 0) return '—';
  const known = run.rows.every((r) => r.costKnown);
  const total = run.rows.reduce((n, r) => n + (r.costUsd ?? 0), 0);
  return known ? money(total) : `${money(total)}（下界）`;
}

export function durText(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

export function runBadges(run: DatasetRun): readonly PillProps[] {
  return [
    {
      text: RUN_STATUS_LABEL[run.status] ?? run.status,
      kind: RUN_STATUS_KIND[run.status] ?? '',
    },
    ...(run.stopReason !== undefined
      ? [{ text: STOP_LABEL[run.stopReason] ?? run.stopReason, kind: 'warn' as const }]
      : []),
  ];
}

/** 采集记录表：列表页（跨数据集，带 dataset 列）与详情页（单数据集）共用 */
export function DatasetRunsTable({
  runs,
  showDataset = false,
}: {
  runs: readonly DatasetRun[];
  showDataset?: boolean;
}) {
  if (runs.length === 0) {
    return html`<div class="hint">还没有采集记录：发起一次采集后在这里看逐行输出。</div>`;
  }
  const headers = [
    ...(showDataset ? ['数据集'] : []),
    'id',
    '状态',
    '已跑 / 计划',
    '正常收尾 / 失败 / 取消',
    '发起人',
    '开始',
    '结束',
  ];
  const rows = runs.map((r) => {
    const c = runCounts(r);
    return [
      ...(showDataset ? [r.dataset] : []),
      r.id,
      {
        text: html`<${Pill}
          text=${RUN_STATUS_LABEL[r.status] ?? r.status}
          kind=${RUN_STATUS_KIND[r.status] ?? ''}
        />`,
      },
      `${r.rows.length} / ${r.rowKeys.length}`,
      `${c.ok} / ${c.failed} / ${c.cancelled}`,
      r.requestedBy,
      when(r.createdAt),
      when(r.finishedAt),
    ];
  });
  // 行点击统一走 onRow（Table 的 onRow 只给下标）
  return html`<${Table} headers=${headers} rows=${rows} onRow=${(i: number) => {
    const r = runs[i];
    if (r !== undefined)
      navigate(`#/datasets/${encodeURIComponent(r.dataset)}/runs/${encodeURIComponent(r.id)}`);
  }} />`;
}

export function InvalidList({ title, items }: { title: string; items: readonly InvalidFile[] }) {
  if (items.length === 0) return null;
  return html`<div class="mt10">
    <${Pill} text=${`${items.length} · ${title}`} kind="bad" />
    <span class="hint"> ${items.map((x) => `${x.name}（${x.reason}）`).join('；')}</span>
  </div>`;
}

export function tokText(r: DatasetRun): string {
  return tok(r.rows.reduce((n, x) => n + x.tokens, 0));
}
