/** 基准跑分页的共用类型与展示小件（列表页 / 详情页共用；行数守卫把视图拆开） */
import { money, pct, tok } from '../format.js';
import { html } from '../html.js';
import { Card, Cards, Pill, type PillProps, Table } from '../ui.js';

export interface BenchCaseCell {
  readonly name: string;
  readonly passed: boolean;
  readonly samples?: number;
  readonly passedSamples?: number;
  readonly durationMs: number;
  readonly tokens: number;
  readonly costUsd?: number;
  readonly tags?: readonly string[];
}

export interface BenchTagSlice {
  readonly tag: string;
  readonly total: number;
  readonly passed: number;
  readonly passRate: number;
}

export interface BenchArmResult {
  readonly id: string;
  readonly label: string;
  readonly model: string;
  readonly agent: string;
  readonly status: 'ok' | 'failed' | 'cancelled';
  readonly report?: string;
  readonly error?: string;
  readonly total: number;
  readonly passed: number;
  readonly passRate: number;
  readonly passRateLow?: number;
  readonly passRateHigh?: number;
  readonly costUsd: number;
  readonly costKnown: boolean;
  readonly tokens: number;
  readonly p50Ms?: number;
  readonly p95Ms?: number;
  readonly maxMs?: number;
  readonly cases: readonly BenchCaseCell[];
  readonly tags?: readonly BenchTagSlice[];
}

export interface BenchArmSpec {
  readonly id: string;
  readonly label: string;
  readonly model?: string;
  readonly agent?: string;
}

export interface BenchParamsView {
  readonly models?: readonly string[];
  readonly agents?: readonly string[];
  readonly agent?: string;
  readonly only?: readonly string[];
  readonly repeat?: number;
  readonly concurrency?: number;
  readonly timeoutMs?: number;
  readonly retries?: number;
  readonly judge?: string;
}

export interface BenchRun {
  readonly id: string;
  readonly createdAt: string;
  readonly finishedAt?: string;
  readonly requestedBy: string;
  readonly status: 'running' | 'done' | 'cancelled' | 'failed';
  readonly jobId?: string;
  readonly stopReason?: string;
  readonly error?: string;
  readonly params: BenchParamsView;
  readonly caseFingerprint: string;
  readonly assetFingerprint: string;
  readonly cases: readonly string[];
  readonly arms: readonly BenchArmSpec[];
  readonly results: readonly BenchArmResult[];
  readonly bestArm?: string;
}

export interface BenchListResponse {
  readonly runs: readonly BenchRun[];
  readonly invalid: readonly { readonly name: string; readonly reason: string }[];
}

export interface BenchDetailResponse {
  readonly run: BenchRun;
}

export const BENCH_STATUS_LABEL: Readonly<Record<string, string>> = {
  running: '进行中',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

export const BENCH_STATUS_KIND: Readonly<Record<string, 'ok' | 'bad' | 'warn' | 'accent' | ''>> = {
  running: 'warn',
  done: 'ok',
  failed: 'bad',
  cancelled: '',
};

export const BENCH_STOP_LABEL: Readonly<Record<string, string>> = {
  completed: '跑完',
  cancelled: '已取消',
  error: '出错',
};

export const ARM_STATUS_LABEL: Readonly<Record<string, string>> = {
  ok: '跑成',
  failed: '失败',
  cancelled: '取消',
};

export function armStatusKind(status: string): 'ok' | 'bad' | '' {
  if (status === 'ok') return 'ok';
  if (status === 'failed') return 'bad';
  return '';
}

/** 榜单顺序与 `bestArmOf` 同一口径：通过率降序 → 成本升序 → p95 升序 → label；没跑成的排后 */
export function rankedArms(results: readonly BenchArmResult[]): BenchArmResult[] {
  const ok = results
    .filter((r) => r.status === 'ok')
    .sort(
      (a, b) =>
        b.passRate - a.passRate ||
        a.costUsd - b.costUsd ||
        (a.p95Ms ?? Number.MAX_SAFE_INTEGER) - (b.p95Ms ?? Number.MAX_SAFE_INTEGER) ||
        a.label.localeCompare(b.label),
    );
  return [...ok, ...results.filter((r) => r.status !== 'ok')];
}

export function durMs(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '—';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

export function armRateText(r: BenchArmResult): string {
  if (r.status !== 'ok') return '—';
  return `${r.passed}/${r.total} · ${pct(r.passRate)}`;
}

/** 95% Wilson 区间只在 repeat ≥ 2 时有；没有就明写「—」，不拿点估计冒充区间 */
export function armCiText(r: BenchArmResult): string {
  if (r.status !== 'ok' || r.passRateLow === undefined || r.passRateHigh === undefined) return '—';
  return `${pct(r.passRateLow)} ~ ${pct(r.passRateHigh)}`;
}

export function runBadges(run: BenchRun): readonly PillProps[] {
  return [
    {
      text: BENCH_STATUS_LABEL[run.status] ?? run.status,
      kind: BENCH_STATUS_KIND[run.status] ?? '',
    },
    ...(run.stopReason !== undefined
      ? [{ text: BENCH_STOP_LABEL[run.stopReason] ?? run.stopReason, kind: 'warn' as const }]
      : []),
  ];
}

function costParts(run: BenchRun): { total: number; known: boolean; any: boolean } {
  const ok = run.results.filter((r) => r.status === 'ok');
  return {
    total: ok.reduce((s, r) => s + r.costUsd, 0),
    known: ok.length > 0 && ok.every((r) => r.costKnown),
    any: ok.length > 0,
  };
}

export function runCostText(run: BenchRun): string {
  const c = costParts(run);
  if (!c.any) return '—';
  return c.known ? money(c.total) : `${money(c.total)}（下界）`;
}

export function runCostKnown(run: BenchRun): boolean {
  return costParts(run).known;
}

export function RunCards({ run }: { run: BenchRun }) {
  const best = run.results.find((r) => r.id === run.bestArm);
  const anyOk = run.results.some((r) => r.status === 'ok');
  return html`<${Cards}>
    <${Card}
      label="冻结用例"
      value=${String(run.cases.length)}
      hint=${`用例指纹 ${run.caseFingerprint.slice(0, 12)}`}
    />
    <${Card}
      label="arm"
      value=${`${run.results.length} / ${run.arms.length}`}
      hint="已出结果 / 计划同台"
    />
    <${Card}
      label="最佳 arm"
      value=${best?.label ?? '—'}
      hint=${best !== undefined ? `${pct(best.passRate)} · ${best.passed}/${best.total}` : '还没有跑成的 arm'}
      tone=${best !== undefined ? 'ok' : ''}
      mono=${false}
    />
    <${Card}
      label="总成本"
      value=${runCostText(run)}
      hint=${!anyOk ? '还没有跑成的 arm' : runCostKnown(run) ? '跑成的 arm 合计' : '有 arm 成本未知（脚本客户端/未定价），这是下界'}
    />
    <${Card} label="资产指纹" value=${run.assetFingerprint.slice(0, 12)} hint="各臂共用同一份冻结资产" />
    <${Card} label="发起人" value=${run.requestedBy} hint=${run.id} mono=${false} />
  </${Cards}>`;
}

const BOARD_HEADERS = [
  '名次',
  'arm',
  '状态',
  '通过率',
  '95% 区间',
  '成本',
  { label: 'tokens', cls: 'num' },
  { label: 'p50 / p95', cls: 'num' },
  '报告',
] as const;

export function Leaderboard({ run }: { run: BenchRun }) {
  const ranked = rankedArms(run.results);
  if (ranked.length === 0) {
    return html`<div class="hint">
      ${run.status === 'running' ? '还没有 arm 跑完：跑完第一个就会出现在榜上' : '没有任何 arm 出结果'}
    </div>`;
  }
  const rows = ranked.map((r, i) => {
    const rank = r.status === 'ok' ? String(i + 1) : '—';
    const name = html`<div class="ops-cell">
      <b class="nowrap">${r.label}</b>${r.id === run.bestArm ? html` <${Pill} text="最佳" kind="ok" />` : null}
      <div class="hint">${r.agent} · ${r.model}</div>
      ${r.error !== undefined ? html`<div class="ops-cell bad">${r.error}</div>` : null}
    </div>`;
    const report =
      r.report !== undefined
        ? html`<a class="nowrap" href=${`#/runs/${encodeURIComponent(r.report)}`}>报告 →</a>`
        : '—';
    return [
      rank,
      name,
      {
        text: html`<${Pill} text=${ARM_STATUS_LABEL[r.status] ?? r.status} kind=${armStatusKind(r.status)} />`,
      },
      armRateText(r),
      armCiText(r),
      { text: r.costKnown ? money(r.costUsd) : r.status === 'ok' ? '未知' : '—', num: true },
      { text: tok(r.tokens), num: true },
      { text: `${durMs(r.p50Ms)} / ${durMs(r.p95Ms)}`, num: true },
      report,
    ];
  });
  return html`<${Table} headers=${BOARD_HEADERS} rows=${rows} />`;
}
