/** 在线闭环页的共用小部件与枚举映射（行数守卫把视图拆成两半） */
import { money, pct, when } from '../format.js';
import { html } from '../html.js';
import { Card, Cards, Panel, Pill } from '../ui.js';
import type { ApprovalView } from './approval-items.js';

export interface StageView {
  readonly at: string;
  readonly round: number;
  readonly kind: string;
  readonly status: string;
  readonly message: string;
  readonly jobId?: string;
  readonly report?: string;
  readonly cycleId?: string;
  readonly pendingIds?: readonly string[];
  readonly passRate?: number;
  readonly deltaPassRate?: number;
  readonly costUsd?: number;
  readonly accepted?: number;
  readonly rsiStopReason?: string;
}

export interface RunView {
  readonly id: string;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly requestedBy: string;
  readonly status: string;
  readonly stopReason?: string;
  readonly params: Record<string, unknown>;
  readonly rounds: number;
  readonly acceptedRounds: number;
  readonly costUsd: number;
  readonly costKnown: boolean;
  readonly baselineReport?: string;
  readonly pendingIds?: readonly string[];
  readonly stages: readonly StageView[];
  readonly lastError?: string;
}

export interface RemoteInfo {
  readonly url: string;
  readonly variant: string | null;
  readonly allowStaging: boolean;
  readonly prompts: readonly string[];
}

export interface LoopResponse {
  readonly active: boolean;
  readonly run: RunView | null;
  readonly runs: readonly RunView[];
  readonly readiness: ReadinessView;
  /** `config.remote` 摘要；缺席（null）= 没配远端 */
  readonly remote?: RemoteInfo | null;
}

export interface LoopDetailResponse {
  readonly run: RunView;
  /** 这条运行仍待批的提案（已处理的会从待批目录移除） */
  readonly approvals: readonly ApprovalView[];
}

export interface ReadinessView {
  readonly calibration: {
    readonly entries: number;
    readonly minEntries: number;
    readonly minAgreement: number;
    readonly enoughEntries: boolean;
    readonly latest: {
      readonly model: string;
      readonly agreement: number;
      readonly report: string;
      readonly at: string | undefined;
    } | null;
    readonly ready: boolean;
  } | null;
  readonly calibrationError?: string;
  readonly latestReport: {
    readonly name: string;
    readonly passRate: number;
    readonly passed: number;
    readonly total: number;
    readonly costUsd: number | null;
    readonly finishedAt: string | null;
  } | null;
  readonly pendingApprovals: number;
  readonly pendingIds: readonly string[];
  readonly workerRunning: boolean;
}

export const STATUS_LABEL: Readonly<Record<string, string>> = {
  running: '运行中',
  awaiting_approval: '等待审批',
  done: '已结束',
};

export const STOP_LABEL: Readonly<Record<string, string>> = {
  max_rounds: '跑满轮数',
  budget: '预算用完',
  no_progress: '连续无进展',
  no_failures: '没有失败样本',
  engineering_only: '失败全是工程故障',
  shrink_stalled: '简化轮未交出提案',
  approval_rejected: '审批被拒绝',
  rolled_back: '验证回归已自动回滚',
  cancelled: '已手动停止',
  server_closed: '服务关闭中断',
  error: '执行出错',
  interrupted: '重启中断',
};

export const STAGE_KIND: Readonly<Record<string, string>> = {
  baseline: '基线评测',
  rsi: 'RSI 轮次',
  approval: '人工审批',
  verify: '采纳后验证',
  rollback: '自动回滚',
  note: '备注',
};

export const STAGE_STATUS: Readonly<Record<string, 'ok' | 'bad' | 'warn' | 'accent' | ''>> = {
  ok: 'ok',
  failed: 'bad',
  waiting: 'warn',
  info: 'accent',
};

export function statusKind(status: string): 'ok' | 'bad' | 'warn' | 'accent' | '' {
  if (status === 'running') return 'accent';
  if (status === 'awaiting_approval') return 'warn';
  return '';
}

export function StageLinks({ s }: { s: StageView }) {
  const links: unknown[] = [];
  if (s.report !== undefined) {
    links.push(
      html`<a href=${`#/runs/${encodeURIComponent(s.report)}`}>报告 ${s.report.slice(0, 16)}</a>`,
    );
  }
  if (s.cycleId !== undefined) {
    links.push(html`<a href=${`#/cycles/${encodeURIComponent(s.cycleId)}`}>轮次 ${s.cycleId}</a>`);
  }
  if (s.pendingIds !== undefined && s.pendingIds.length > 0) {
    links.push(html`<a href="#/ops/approvals">审批（${s.pendingIds.length}）</a>`);
  }
  if (s.jobId !== undefined) links.push(html`<span class="hint">job ${s.jobId}</span>`);
  return html`<div class="chips">${links.length === 0 ? html`<span class="hint">—</span>` : links}</div>`;
}

export function ReadinessPanel({ r }: { r: ReadinessView }) {
  const cal = r.calibration;
  return html`<${Panel} title="闭环就绪度" hint="服务端同一刻取齐：校准 / 最新报告 / 待批 / 工作区锁">
    ${
      r.calibrationError !== undefined
        ? html`<div class="mt10"><${Pill} text="校准读数读取失败" kind="bad" /><span class="ops-cell bad"> ${r.calibrationError}</span></div>`
        : null
    }
    <${Cards}>
      <${Card}
        label="判官校准样本"
        value=${cal === null ? '—' : `${cal.entries} / ${cal.minEntries} 条`}
        hint=${
          cal === null
            ? '读不出来'
            : cal.latest === null
              ? `还没有带 judgeCalibration 的报告（一致率门槛 ${pct(cal.minAgreement)}）`
              : `最近一致率 ${pct(cal.latest.agreement)}（门槛 ${pct(cal.minAgreement)}）· ${cal.latest.report}`
        }
        tone=${cal === null ? '' : cal.ready ? 'ok' : 'warn'}
      />
      <${Card}
        label="待批提案"
        value=${`${r.pendingApprovals}`}
        hint=${r.pendingApprovals > 0 ? `待批：${r.pendingIds.join(', ')}` : '没有待批：闭环不会被审批卡住'}
        tone=${r.pendingApprovals > 0 ? 'warn' : ''}
      />
      <${Card}
        label="最新评测报告"
        value=${r.latestReport === null ? '—' : pct(r.latestReport.passRate)}
        hint=${
          r.latestReport === null
            ? '还没有报告：闭环的第一步就是基线评测'
            : `${r.latestReport.passed}/${r.latestReport.total} · ${when(r.latestReport.finishedAt)}`
        }
        tone=${r.latestReport === null ? '' : r.latestReport.passRate >= 1 ? 'ok' : 'warn'}
      />
      <${Card}
        label="工作区锁"
        value=${r.workerRunning ? '被占用' : '空闲'}
        hint=${
          r.workerRunning
            ? 'CLI / rsi --watch 持锁中：等它结束再启动闭环'
            : '启动闭环时会自己持锁，与 CLI 互斥'
        }
        tone=${r.workerRunning ? 'bad' : ''}
      />
    </${Cards}>
    ${
      r.latestReport !== null
        ? html`<div class="mt8">
          <a href=${`#/runs/${encodeURIComponent(r.latestReport.name)}`}>打开最新报告</a>
          <span class="hint"> · 校准样本与判官在</span> <a href="#/ops/label">标注页</a>
        </div>`
        : null
    }
  </${Panel}>`;
}

/** 一次闭环运行的四张读数卡（闭环页与详情页共用） */
export function RunCards({ run }: { run: RunView }) {
  const p = run.params;
  return html`<${Cards}>
    <${Card} label="轮次" value=${`${run.rounds}`} hint=${`已采纳 ${run.acceptedRounds} 轮`} />
    <${Card}
      label="累计成本"
      value=${money(run.costUsd)}
      hint=${
        run.costKnown
          ? p.budgetUsd !== undefined
            ? `预算上限 ${money(Number(p.budgetUsd))}`
            : '未设预算上限'
          : '有步骤没定价：这是下界'
      }
      tone=${p.budgetUsd !== undefined && run.costUsd >= Number(p.budgetUsd) ? 'warn' : ''}
    />
    <${Card}
      label="轮数上限"
      value=${p.maxRounds === undefined ? '持续' : String(p.maxRounds)}
      hint=${`间隔 ${String(p.everySec ?? 0)}s`}
    />
    <${Card}
      label="审批门槛"
      value=${typeof p.requireApproval === 'string' ? p.requireApproval.toUpperCase() : '关'}
      hint=${`基线评测 ${p.baseline === false ? '关' : '开'} · 采纳后验证 ${p.verifyAfterAccept === false ? '关' : '开'}`}
    />
  </${Cards}>`;
}
