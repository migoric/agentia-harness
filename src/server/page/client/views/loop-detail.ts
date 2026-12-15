/** 单次闭环运行详情：一条时间线内嵌报告失败用例 / 轮次采纳与门禁 / 就地审批 / 账本链接 */
import { useEffect, useState } from 'preact/hooks';
import { api, toast } from '../api.js';
import { DetailHead, Loadable } from '../common.js';
import { useResource } from '../context.js';
import { when } from '../format.js';
import { html } from '../html.js';
import { fetchSession, writeJson } from '../ops-api.js';
import { OpsError } from '../ops-ui.js';
import type { CycleDetail, RunDetailResponse } from '../types.js';
import { Panel, Pill } from '../ui.js';
import { ApprovalItems } from './approval-items.js';
import { type LoopEvidenceMaps, LoopTimeline, type ReportEvidenceData } from './loop-evidence.js';
import {
  type LoopDetailResponse,
  RunCards,
  STATUS_LABEL,
  STOP_LABEL,
  statusKind,
} from './loop-parts.js';

interface DetailData extends LoopEvidenceMaps {
  readonly d: LoopDetailResponse;
}

async function loadDetail(id: string): Promise<DetailData> {
  const d = await api<LoopDetailResponse>(`/api/loop/${encodeURIComponent(id)}`);
  const names = new Set<string>();
  if (d.run.baselineReport !== undefined) names.add(d.run.baselineReport);
  for (const s of d.run.stages) if (s.report !== undefined) names.add(s.report);
  const cycleIds = new Set<string>();
  for (const s of d.run.stages) if (s.cycleId !== undefined) cycleIds.add(s.cycleId);
  const [reports, cycles] = await Promise.all([
    Promise.all(
      [...names].map(async (name): Promise<ReportEvidenceData> => {
        try {
          const x = await api<RunDetailResponse>(`/api/reports/${encodeURIComponent(name)}`);
          return { name, run: x.run };
        } catch {
          return { name };
        }
      }),
    ),
    Promise.all(
      [...cycleIds].map(async (cid): Promise<CycleDetail | null> => {
        try {
          const x = await api<{ cycle: CycleDetail }>(`/api/rsi/cycles/${encodeURIComponent(cid)}`);
          return x.cycle;
        } catch {
          return null;
        }
      }),
    ),
  ]);
  const cycleOf = new Map<string, CycleDetail>();
  for (const c of cycles) if (c !== null) cycleOf.set(c.cycleId, c);
  return { d, reportOf: new Map(reports.map((r) => [r.name, r])), cycleOf };
}

export function LoopDetailView({ id }: { id: string }) {
  const [nonce, setNonce] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const res = useResource(() => loadDetail(id), [id, nonce]);
  const sess = useResource(() => fetchSession().catch(() => null), [nonce]);
  const bump = (): void => setNonce((n) => n + 1);
  const status = res.data?.d.run.status;
  useEffect(() => {
    if (status === undefined || status === 'done') return;
    const t = setInterval(() => setNonce((n) => n + 1), 2000);
    return () => clearInterval(t);
  }, [status]);

  const stop = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await writeJson('POST', '/api/loop/stop', {});
      toast('已请求停止在线闭环');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      bump();
    }
  };

  const session = sess.data ?? null;
  const canOperate =
    session === null || session.authenticated === true || session.authEnabled === false;
  return html`<${Loadable}
    res=${res}
    render=${(x: DetailData) => {
      const run = x.d.run;
      const pending = new Set(run.pendingIds ?? []);
      const mine = x.d.approvals.filter((r) => pending.has(r.id));
      const loopOf = new Map<string, string>(run.pendingIds?.map((pid) => [pid, run.id]) ?? []);
      return html`<div class="stack">
        <${DetailHead}
          title=${`闭环 ${run.id}`}
          meta=${`启动于 ${when(run.startedAt)} · 由 ${run.requestedBy} 提交${
            run.finishedAt !== undefined ? ` · 结束于 ${when(run.finishedAt)}` : ''
          }`}
          backHref="#/loop"
          backLabel="返回在线闭环"
          actions=${html`<div class="chips">
            ${
              run.status !== 'done' && canOperate
                ? html`<button class="ghost" disabled=${busy} onClick=${() => void stop()}>
                  ${busy ? '停止中…' : '停止闭环'}
                </button>`
                : null
            }
            <a class="chip" href="#/ledger">决策账本</a>
          </div>`}
        />
        <${OpsError} error=${error} />
        <${Panel}
          title="状态"
          hint=${run.finishedAt !== undefined ? `结束于 ${when(run.finishedAt)}` : '正在进行'}
          badges=${[
            { text: STATUS_LABEL[run.status] ?? run.status, kind: statusKind(run.status) },
            ...(run.stopReason !== undefined
              ? [{ text: STOP_LABEL[run.stopReason] ?? run.stopReason, kind: 'warn' as const }]
              : []),
          ]}
        >
          <${RunCards} run=${run} />
          ${
            run.lastError !== undefined
              ? html`<div class="mt10">
                <${Pill} text="原因" kind="bad" /><span class="ops-cell bad"> ${run.lastError}</span>
              </div>`
              : null
          }
          ${
            run.status === 'awaiting_approval'
              ? html`<div class="mt10">
                <div class="chips">
                  <${Pill} text="等待人工审批" kind="warn" />
                  <span class="hint">批准后闭环自动跑采纳后验证；全部拒绝则闭环停下</span>
                </div>
                <${ApprovalItems}
                  records=${mine}
                  loopOf=${loopOf}
                  onActed=${bump}
                  hint=${
                    mine.length === 0
                      ? '待批结果可能刚被处理，闭环正在推进…'
                      : '与「操作台 · 审批」是同一批待批提案'
                  }
                />
              </div>`
              : null
          }
        </${Panel}>
        <${LoopTimeline} run=${run} evidence=${{ reportOf: x.reportOf, cycleOf: x.cycleOf }} />
        <${Panel} title="下一步" hint="这条闭环之后可以做什么">
          <div class="chips">
            <a class="chip" href="#/loop">再启动一条闭环</a>
            <a class="chip" href="#/ops/label">补齐判官校准</a>
            <a class="chip" href="#/ledger">看决策账本</a>
          </div>
        </${Panel}>
      </div>`;
    }}
  />`;
}
