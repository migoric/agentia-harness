/** 在线闭环：把标注校准 → 基线评测 → RSI → 审批 → 采纳后验证 串成一条可观测的流水线 */
import { useEffect, useState } from 'preact/hooks';
import { api, toast } from '../api.js';
import { Loadable } from '../common.js';
import { useResource } from '../context.js';
import { money, when } from '../format.js';
import { html } from '../html.js';
import { fetchSession, writeJson } from '../ops-api.js';
import { OpsError } from '../ops-ui.js';
import { Card, Cards, Empty, Panel, Pill } from '../ui.js';
import {
  ReadinessPanel,
  type ReadinessView,
  STAGE_KIND,
  STAGE_STATUS,
  STATUS_LABEL,
  STOP_LABEL,
  StageLinks,
  type StageView,
  statusKind,
} from './loop-parts.js';

interface RunView {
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

interface LoopResponse {
  readonly active: boolean;
  readonly run: RunView | null;
  readonly runs: readonly RunView[];
  readonly readiness: ReadinessView;
}

export function LoopView() {
  const [nonce, setNonce] = useState(0);
  const res = useResource(() => api<LoopResponse>('/api/loop'), [nonce]);
  const sess = useResource(() => fetchSession().catch(() => null), [nonce]);
  const bump = (): void => setNonce((n) => n + 1);
  useEffect(() => {
    const t = setInterval(() => setNonce((n) => n + 1), 2000);
    return () => clearInterval(t);
  }, []);
  const session = sess.data ?? null;
  const canOperate =
    session === null || session.authenticated === true || session.authEnabled === false;
  return html`<${Loadable}
    res=${res}
    render=${(d: LoopResponse) => html`<div class="stack">
      ${
        d.run === null
          ? html`<${Panel} title="在线闭环" hint="还没有运行过：设好参数点「启动」或直接用下方表单"><${Empty} title="还没有闭环运行" hint="启动后：基线评测 → RSI → 待批（会停下）→ 采纳后验证 → 下一轮" /></${Panel}>`
          : html`<${RunPanel} run=${d.run} active=${d.active} canOperate=${canOperate} onBump=${bump} />`
      }
      <${ReadinessPanel} r=${d.readiness} />
      <${StartPanel} active=${d.active} canOperate=${canOperate} onStarted=${bump} />
      <${HistoryPanel} runs=${d.runs} />
    </div>`}
  />`;
}

function RunPanel({
  run,
  active,
  canOperate,
  onBump,
}: {
  run: RunView;
  active: boolean;
  canOperate: boolean;
  onBump: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
      onBump();
    }
  };
  const p = run.params;
  return html`<${Panel}
    title="当前闭环"
    hint=${`${run.id} · 启动于 ${when(run.startedAt)} · 由 ${run.requestedBy}`}
    badges=${[
      { text: STATUS_LABEL[run.status] ?? run.status, kind: statusKind(run.status) },
      ...(run.stopReason !== undefined
        ? [{ text: STOP_LABEL[run.stopReason] ?? run.stopReason, kind: 'warn' as const }]
        : []),
    ]}
    actions=${
      active
        ? html`<button class="ghost" disabled=${busy || !canOperate} onClick=${() => void stop()}>
          ${busy ? '停止中…' : '停止闭环'}
        </button>`
        : null
    }
  >
    <${OpsError} error=${error} />
    <${Cards}>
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
      <${Card} label="轮数上限" value=${p.maxRounds === undefined ? '持续' : String(p.maxRounds)} hint=${`间隔 ${String(p.everySec ?? 0)}s`} />
      <${Card}
        label="审批门槛"
        value=${typeof p.requireApproval === 'string' ? p.requireApproval.toUpperCase() : '关'}
        hint=${`基线评测 ${p.baseline === false ? '关' : '开'} · 采纳后验证 ${p.verifyAfterAccept === false ? '关' : '开'}`}
      />
    </${Cards}>
    ${
      run.status === 'awaiting_approval'
        ? html`<div class="mt10">
          <${Pill} text="等待审批" kind="warn" />
          <span class="hint"> 待批：${(run.pendingIds ?? []).join(', ') || '—'} —— </span>
          <a href="#/ops/approvals">去操作台审批</a>
          <span class="hint">（批准后闭环自动继续跑采纳后验证；全部拒绝则闭环停下）</span>
        </div>`
        : null
    }
    ${
      run.lastError !== undefined
        ? html`<div class="mt10"><${Pill} text="原因" kind="bad" /><span class="ops-cell bad"> ${run.lastError}</span></div>`
        : null
    }
    <div class="mt10">
      ${
        run.stages.length === 0
          ? html`<div class="hint">等第一阶段开始…</div>`
          : html`<div class="table-wrap"><table class="tbl">
            <thead><tr><th>轮</th><th>阶段</th><th>状态</th><th>说明</th><th>产物</th></tr></thead>
            <tbody>
              ${run.stages.map(
                (s, i) => html`<tr key=${`${run.id}:${i}`}>
                  <td>${s.round === 0 ? '基线' : String(s.round)}</td>
                  <td>${STAGE_KIND[s.kind] ?? s.kind}</td>
                  <td><${Pill} text=${s.status} kind=${STAGE_STATUS[s.status] ?? ''} /></td>
                  <td><div class="ops-cell">${s.message}<div class="hint">${when(s.at)}</div></div></td>
                  <td><${StageLinks} s=${s} /></td>
                </tr>`,
              )}
            </tbody>
          </table></div>`
      }
    </div>
  </${Panel}>`;
}

function StartPanel({
  active,
  canOperate,
  onStarted,
}: {
  active: boolean;
  canOperate: boolean;
  onStarted: () => void;
}) {
  const [maxRounds, setMaxRounds] = useState('1');
  const [everySec, setEverySec] = useState('0');
  const [budgetUsd, setBudgetUsd] = useState('');
  const [requireApproval, setRequireApproval] = useState('');
  const [knobs, setKnobs] = useState('');
  const [baseline, setBaseline] = useState(true);
  const [verifyAfterAccept, setVerifyAfterAccept] = useState(true);
  const [agent, setAgent] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async (): Promise<void> => {
    const params: Record<string, unknown> = { baseline, verifyAfterAccept };
    if (maxRounds.trim() !== '') params.maxRounds = Number(maxRounds);
    if (everySec.trim() !== '') params.everySec = Number(everySec);
    if (budgetUsd.trim() !== '') params.budgetUsd = Number(budgetUsd);
    if (requireApproval !== '') params.requireApproval = requireApproval;
    if (knobs !== '') params.knobs = knobs;
    if (agent.trim() !== '') params.agent = agent.trim();
    setBusy(true);
    setError(null);
    try {
      const r = await writeJson<{ run: RunView }>('POST', '/api/loop', params);
      toast(`已启动在线闭环 ${r.run.id}`);
      onStarted();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return html`<${Panel}
    title="启动在线闭环"
    hint="每一段都落成操作台任务（同一条串行队列 + 工作区锁）；要人批的提案会停下等审批"
  >
    <div class="ops-form">
      <label>
        <span>最多轮数（留空 = 持续跑，受预算 / 无进展 / 停止约束）</span>
        <input type="text" value=${maxRounds} onInput=${(e: Event) => setMaxRounds((e.target as HTMLInputElement).value)} />
      </label>
      <label>
        <span>轮间隔秒（有限轮数缺省 0；持续跑缺省 60）</span>
        <input type="text" value=${everySec} onInput=${(e: Event) => setEverySec((e.target as HTMLInputElement).value)} />
      </label>
      <label>
        <span>总预算 USD（留空 = 不设）</span>
        <input type="text" value=${budgetUsd} onInput=${(e: Event) => setBudgetUsd((e.target as HTMLInputElement).value)} />
      </label>
      <label>
        <span>审批门槛（requireApproval）</span>
        <select class="select" value=${requireApproval} onChange=${(e: Event) => setRequireApproval((e.target as HTMLSelectElement).value)}>
          <option value="">不要求（自动采纳）</option>
          <option value="l1">l1：改措辞也要人批</option>
          <option value="l2">l2：能力边界改动要人批</option>
          <option value="l3">l3：所有改动都要人批</option>
        </select>
      </label>
      <label>
        <span>旋钮级别（knobs）</span>
        <select class="select" value=${knobs} onChange=${(e: Event) => setKnobs((e.target as HTMLSelectElement).value)}>
          <option value="">不放开</option>
          <option value="l1">l1</option>
          <option value="l2">l2</option>
          <option value="l3">l3</option>
        </select>
      </label>
      <label>
        <span>agent（留空 = 默认主 agent）</span>
        <input type="text" value=${agent} onInput=${(e: Event) => setAgent((e.target as HTMLInputElement).value)} />
      </label>
      <label class="wide">
        <span>开关</span>
        <span class="chips">
          <label class="chip"><input type="checkbox" checked=${baseline} onChange=${(e: Event) => setBaseline((e.target as HTMLInputElement).checked)} /> 先跑基线评测</label>
          <label class="chip"><input type="checkbox" checked=${verifyAfterAccept} onChange=${(e: Event) => setVerifyAfterAccept((e.target as HTMLInputElement).checked)} /> 采纳后跑验证评测</label>
        </span>
      </label>
      <button class="ghost primary" disabled=${busy || active || !canOperate} onClick=${() => void start()}>
        ${active ? '已有闭环在运行' : busy ? '启动中…' : '启动在线闭环'}
      </button>
    </div>
    ${!canOperate ? html`<div class="hint mt8">需要先登录：<a href="#/ops">到操作台登录</a>（会话 cookie + CSRF 后即可启动）</div>` : null}
    <${OpsError} error=${error} />
  </${Panel}>`;
}

function HistoryPanel({ runs }: { runs: readonly RunView[] }) {
  return html`<${Panel} title="历史运行" hint="落盘在 .workspace/platform/loop-runs/；新在前">
    ${
      runs.length === 0
        ? html`<${Empty} title="还没有运行记录" hint="启动一次在线闭环，这里会出现每一轮的阶段、报告与成本。" />`
        : html`<div class="table-wrap"><table class="tbl">
          <thead><tr><th>id</th><th>状态</th><th>轮次</th><th>采纳</th><th>成本</th><th>启动人</th><th>开始</th><th>结束</th></tr></thead>
          <tbody>
            ${runs.map(
              (r) => html`<tr>
                <td class="name">${r.id}</td>
                <td><${Pill} text=${`${STATUS_LABEL[r.status] ?? r.status}${r.stopReason !== undefined ? ` · ${STOP_LABEL[r.stopReason] ?? r.stopReason}` : ''}`} kind=${statusKind(r.status)} /></td>
                <td>${r.rounds}</td>
                <td>${r.acceptedRounds}</td>
                <td class="mono">${money(r.costUsd)}${r.costKnown ? '' : '（下界）'}</td>
                <td>${r.requestedBy}</td>
                <td>${when(r.startedAt)}</td>
                <td>${when(r.finishedAt)}</td>
              </tr>`,
            )}
          </tbody>
        </table></div>`
    }
  </${Panel}>`;
}
