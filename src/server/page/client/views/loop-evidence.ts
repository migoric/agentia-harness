/** 闭环详情页的证据内嵌：报告摘要（失败用例）/ 轮次摘要（采纳与门禁）/ 按轮分组的时间线 */
import { money, pct, when } from '../format.js';
import { html } from '../html.js';
import type { CycleDetail, RunDetail } from '../types.js';
import { Bar, Panel, Pill, type PillProps } from '../ui.js';
import { type RunView, STAGE_KIND, STAGE_STATUS, type StageView } from './loop-parts.js';

export interface ReportEvidenceData {
  readonly name: string;
  readonly run?: RunDetail;
}

export interface LoopEvidenceMaps {
  readonly reportOf: ReadonlyMap<string, ReportEvidenceData>;
  readonly cycleOf: ReadonlyMap<string, CycleDetail>;
}

function ReportEvidence({ name, data }: { name: string; data: ReportEvidenceData | undefined }) {
  const r = data?.run;
  const failed = r ? r.cases.filter((c) => !c.passed) : [];
  return html`<div class="loop-evidence">
    <div class="chips">
      <a class="chip" href=${`#/runs/${encodeURIComponent(name)}`}>报告 ${name}</a>
      ${
        r
          ? html`<span class="hint">${pct(r.passRate)} · ${r.passed}/${r.total} · ${money(r.costUsd)}</span>`
          : html`<span class="hint">报告明细不可读（文件可能已不在）</span>`
      }
    </div>
    ${r ? html`<div class="mt8"><${Bar} rate=${r.passRate} /></div>` : null}
    ${
      r && failed.length > 0
        ? html`<div class="mt8">
          <div class="hint">失败 ${failed.length} 条${failed.length > 6 ? '（只列前 6 条）' : ''}：</div>
          <ul class="evidence-fails">
            ${failed.slice(0, 6).map(
              (c) => html`<li>
                <span class="name">${c.name}</span>${
                  c.excerpt ? html`<span class="hint"> — ${c.excerpt.slice(0, 140)}</span>` : null
                }
              </li>`,
            )}
          </ul>
        </div>`
        : null
    }
  </div>`;
}

function CycleEvidence({ cycleId, cycle }: { cycleId: string; cycle: CycleDetail | undefined }) {
  const rows = cycle?.verifiedDetail ?? [];
  return html`<div class="loop-evidence">
    <div class="chips">
      <a class="chip" href=${`#/cycles/${encodeURIComponent(cycleId)}`}>轮次 ${cycleId}</a>
      ${
        cycle
          ? html`<span class="hint">
            验证 ${cycle.verified} · 采纳 ${cycle.accepted}${
              cycle.costUsd !== undefined && cycle.costUsd !== null
                ? ` · ${money(cycle.costUsd)}`
                : ''
            }
          </span>`
          : html`<span class="hint">轮次明细不可读</span>`
      }
    </div>
    ${
      rows.length > 0
        ? html`<div class="table-wrap mt8"><table class="tbl">
          <thead><tr><th>提案</th><th>目标</th><th>结果</th><th>门禁理由</th></tr></thead>
          <tbody>
            ${rows.map(
              (v) => html`<tr>
                <td class="name">${v.proposalId}</td>
                <td class="muted">${v.target || '—'}</td>
                <td><${Pill} text=${v.adopted ? '采纳' : '拒绝'} kind=${v.adopted ? 'ok' : 'bad'} /></td>
                <td class="muted">${v.gateReason || (v.adopted ? '—（已采纳）' : '—')}</td>
              </tr>`,
            )}
          </tbody>
        </table></div>`
        : null
    }
  </div>`;
}

function StageRow({ s, evidence }: { s: StageView; evidence: LoopEvidenceMaps }) {
  const rep = s.report !== undefined ? evidence.reportOf.get(s.report) : undefined;
  const cyc = s.cycleId !== undefined ? evidence.cycleOf.get(s.cycleId) : undefined;
  return html`<div class="loop-stage">
    <div class="chips">
      <${Pill} text=${s.status} kind=${STAGE_STATUS[s.status] ?? ''} />
      <b>${STAGE_KIND[s.kind] ?? s.kind}</b>
      <span class="ops-cell">${s.message}</span>
      <span class="hint">${when(s.at)}${s.jobId !== undefined ? ` · job ${s.jobId}` : ''}</span>
    </div>
    ${s.report !== undefined ? html`<${ReportEvidence} name=${s.report} data=${rep} />` : null}
    ${s.cycleId !== undefined ? html`<${CycleEvidence} cycleId=${s.cycleId} cycle=${cyc} />` : null}
    ${
      s.pendingIds !== undefined && s.pendingIds.length > 0
        ? html`<div class="chips mt8">
          <span class="hint">待批：</span>
          ${s.pendingIds.map((id) => html`<a class="chip" href="#/ops/approvals">${id}</a>`)}
        </div>`
        : null
    }
  </div>`;
}

function roundBadges(stages: readonly StageView[]): PillProps[] {
  const out: PillProps[] = [];
  for (const s of stages) {
    if (s.passRate !== undefined && s.kind !== 'rsi') {
      const delta = s.deltaPassRate;
      out.push({
        text: `${pct(s.passRate)}${
          delta !== undefined ? `（${delta >= 0 ? '+' : ''}${(delta * 100).toFixed(1)}pt）` : ''
        }`,
        kind: delta !== undefined && delta < 0 ? 'bad' : s.passRate >= 1 ? 'ok' : 'warn',
      });
    }
    if (s.accepted !== undefined && s.accepted > 0) {
      out.push({ text: `采纳 ${s.accepted}`, kind: 'ok' });
    }
    if (s.status === 'failed') out.push({ text: '有失败步骤', kind: 'bad' });
    if (s.status === 'waiting') out.push({ text: '等待审批', kind: 'warn' });
  }
  return out;
}

function splitRounds(stages: readonly StageView[]): { round: number; stages: StageView[] }[] {
  const groups: { round: number; stages: StageView[] }[] = [];
  for (const s of stages) {
    const last = groups[groups.length - 1];
    if (last && last.round === s.round) last.stages.push(s);
    else groups.push({ round: s.round, stages: [s] });
  }
  return groups;
}

export function LoopTimeline({ run, evidence }: { run: RunView; evidence: LoopEvidenceMaps }) {
  const groups = splitRounds(run.stages);
  if (groups.length === 0) return html`<div class="hint">等第一阶段开始…</div>`;
  return html`<div class="stack">${groups.map(
    (g) => html`<${Panel}
      title=${g.round === 0 ? '基线 · 第 0 步' : `第 ${g.round} 轮`}
      hint=${g.stages[0] ? when(g.stages[0].at) : ''}
      badges=${roundBadges(g.stages)}
    >
      ${g.stages.map((s, i) => html`<${StageRow} s=${s} evidence=${evidence} key=${i} />`)}
    </${Panel}>`,
  )}</div>`;
}
