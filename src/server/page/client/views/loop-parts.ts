/** 在线闭环页的共用小部件与枚举映射（行数守卫把视图拆成两半） */
import { pct, when } from '../format.js';
import { html } from '../html.js';
import { Card, Cards, Panel, Pill } from '../ui.js';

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
