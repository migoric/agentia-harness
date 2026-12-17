/** 在线闭环工作台：当前运行（待批提案就地处理）/ 就绪度 / 启动 / 历史（行可点进详情） */
import { useEffect, useState } from 'preact/hooks';
import { api, toast } from '../api.js';
import { Loadable } from '../common.js';
import { useResource } from '../context.js';
import { money, when } from '../format.js';
import { html } from '../html.js';
import { fetchSession, writeJson } from '../ops-api.js';
import { OpsError } from '../ops-ui.js';
import { navigate } from '../router.js';
import { Empty, Panel, Pill } from '../ui.js';
import { ApprovalItems, type ApprovalView } from './approval-items.js';
import {
  type LoopResponse,
  ReadinessPanel,
  type RemoteInfo,
  RunCards,
  type RunView,
  STAGE_KIND,
  STAGE_STATUS,
  STATUS_LABEL,
  STOP_LABEL,
  StageLinks,
  statusKind,
} from './loop-parts.js';
import { ReleasesPanel } from './loop-releases.js';
import { awaitingLoopMap } from './ops-approvals.js';

export function LoopView() {
  const [nonce, setNonce] = useState(0);
  const res = useResource(() => api<LoopResponse>('/api/loop'), [nonce]);
  const sess = useResource(() => fetchSession().catch(() => null), [nonce]);
  const appr = useResource(
    () =>
      api<{ records: readonly ApprovalView[] }>('/api/approvals').catch(() => ({
        records: [] as readonly ApprovalView[],
      })),
    [nonce],
  );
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
          ? html`<${Panel}
            title="在线闭环"
            hint="还没有运行过：设好参数点「启动」或直接用下方表单"
          ><${Empty}
              title="还没有闭环运行"
              hint="启动后：基线评测 → RSI → 待批（会停下）→ 采纳后验证 → 下一轮"
            /></${Panel}>`
          : html`<${RunPanel}
            run=${d.run}
            active=${d.active}
            canOperate=${canOperate}
            approvals=${appr.data?.records ?? []}
            loopOf=${awaitingLoopMap(d)}
            onBump=${bump}
          />`
      }
      <${ReadinessPanel} r=${d.readiness} />
      <${StartPanel}
        active=${d.active}
        canOperate=${canOperate}
        remote=${d.remote ?? null}
        onStarted=${bump}
      />
      <${ReleasesPanel} nonce=${nonce} canOperate=${canOperate} onChanged=${bump} />
      <${HistoryPanel} runs=${d.runs} />
    </div>`}
  />`;
}

function RunPanel({
  run,
  active,
  canOperate,
  approvals,
  loopOf,
  onBump,
}: {
  run: RunView;
  active: boolean;
  canOperate: boolean;
  approvals: readonly ApprovalView[];
  loopOf: ReadonlyMap<string, string>;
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
  const pending = new Set(run.pendingIds ?? []);
  const mine = approvals.filter((r) => pending.has(r.id));
  return html`<${Panel}
    title="当前闭环"
    hint=${`${run.id} · 启动于 ${when(run.startedAt)} · 由 ${run.requestedBy}`}
    badges=${[
      { text: STATUS_LABEL[run.status] ?? run.status, kind: statusKind(run.status) },
      ...(run.stopReason !== undefined
        ? [{ text: STOP_LABEL[run.stopReason] ?? run.stopReason, kind: 'warn' as const }]
        : []),
    ]}
    actions=${html`<div class="chips">
      ${
        active
          ? html`<button class="ghost" disabled=${busy || !canOperate} onClick=${() => void stop()}>
            ${busy ? '停止中…' : '停止闭环'}
          </button>`
          : null
      }
      <a class="chip" href=${`#/loop/${encodeURIComponent(run.id)}`}>闭环详情 →</a>
    </div>`}
  >
    <${OpsError} error=${error} />
    <${RunCards} run=${run} />
    ${
      run.status === 'awaiting_approval'
        ? html`<div class="mt10">
          <div class="chips">
            <${Pill} text="等待审批" kind="warn" />
            <span class="hint">
              待批 ${(run.pendingIds ?? []).join(', ') || '—'} · 批准后自动继续采纳后验证；全拒则闭环停下
            </span>
          </div>
          <${ApprovalItems}
            records=${mine}
            loopOf=${loopOf}
            onActed=${onBump}
            hint="也可以到「操作台 · 审批」处理，两边是同一批待批提案"
          />
        </div>`
        : null
    }
    ${
      run.lastError !== undefined
        ? html`<div class="mt10">
          <${Pill} text="原因" kind="bad" /><span class="ops-cell bad"> ${run.lastError}</span>
        </div>`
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
  remote,
  onStarted,
}: {
  active: boolean;
  canOperate: boolean;
  remote: RemoteInfo | null;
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
  const [remoteOn, setRemoteOn] = useState(false);
  const [remoteUrl, setRemoteUrl] = useState('');
  const [remoteVariant, setRemoteVariant] = useState('');
  const [remoteWorld, setRemoteWorld] = useState(false);
  const [autoRollback, setAutoRollback] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async (): Promise<void> => {
    const params: Record<string, unknown> = { baseline, verifyAfterAccept, autoRollback };
    if (remoteOn) {
      params.remote = {
        ...(remoteUrl.trim() !== '' ? { url: remoteUrl.trim() } : {}),
        ...(remoteVariant.trim() !== '' ? { variant: remoteVariant.trim() } : {}),
        ...(remoteWorld ? { world: true } : {}),
      };
    }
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
        <span title="留空 = 持续跑，受预算 / 无进展 / 停止约束">最多轮数（留空 = 持续跑）</span>
        <input type="text" value=${maxRounds} onInput=${(e: Event) => setMaxRounds((e.target as HTMLInputElement).value)} />
      </label>
      <label>
        <span title="有限轮数缺省 0；持续跑缺省 60">轮间隔秒（默认 0 / 持续跑 60）</span>
        <input type="text" value=${everySec} onInput=${(e: Event) => setEverySec((e.target as HTMLInputElement).value)} />
      </label>
      <label>
        <span>总预算 USD（留空不设）</span>
        <input type="text" value=${budgetUsd} onInput=${(e: Event) => setBudgetUsd((e.target as HTMLInputElement).value)} />
      </label>
      <label>
        <span title="requireApproval：0 / l1 / l2 / l3">审批门槛</span>
        <select class="select" value=${requireApproval} onChange=${(e: Event) => setRequireApproval((e.target as HTMLSelectElement).value)}>
          <option value="">不要求（自动采纳）</option>
          <option value="l1">l1：改措辞也要人批</option>
          <option value="l2">l2：能力边界改动要人批</option>
          <option value="l3">l3：所有改动都要人批</option>
        </select>
      </label>
      <label>
        <span title="knobs：允许自动改动的级别">旋钮级别</span>
        <select class="select" value=${knobs} onChange=${(e: Event) => setKnobs((e.target as HTMLSelectElement).value)}>
          <option value="">不放开</option>
          <option value="l1">l1</option>
          <option value="l2">l2</option>
          <option value="l3">l3</option>
        </select>
      </label>
      <label>
        <span>agent（留空 = 主 agent）</span>
        <input type="text" value=${agent} onInput=${(e: Event) => setAgent((e.target as HTMLInputElement).value)} />
      </label>
      <label class="wide">
        <span>远端（可选）</span>
        <span class="chips">
          <label class="chip" title="rsi 候选写进远端服务，verify 也打远端"><input type="checkbox" checked=${remoteOn} disabled=${remote === null} onChange=${(e: Event) => setRemoteOn((e.target as HTMLInputElement).checked)} /> 连远端服务（候选 / 验证都走远端）</label>
          <label class="chip"><input type="checkbox" checked=${remoteWorld} disabled=${!remoteOn} onChange=${(e: Event) => setRemoteWorld((e.target as HTMLInputElement).checked)} /> 远端带回世界快照</label>
        </span>
      </label>
      ${
        remote === null
          ? html`<div class="hint" title="见 docs/rsi.md「配置 remote」">未配置 remote 段，只能本地跑</div>`
          : null
      }
      ${
        remoteOn && remote !== null
          ? html`<label>
              <span>远端地址（留空 = ${remote.url}）</span>
              <input type="text" value=${remoteUrl} placeholder=${remote.url} onInput=${(e: Event) => setRemoteUrl((e.target as HTMLInputElement).value)} />
            </label>
            <label>
              <span>变体槽（影子 / 金丝雀）</span>
              <input type="text" value=${remoteVariant} placeholder=${remote.variant ?? '已发布那份'} onInput=${(e: Event) => setRemoteVariant((e.target as HTMLInputElement).value)} />
            </label>`
          : null
      }
      <label class="wide">
        <span>开关</span>
        <span class="chips">
          <label class="chip"><input type="checkbox" checked=${baseline} onChange=${(e: Event) => setBaseline((e.target as HTMLInputElement).checked)} /> 先跑基线评测</label>
          <label class="chip"><input type="checkbox" checked=${verifyAfterAccept} onChange=${(e: Event) => setVerifyAfterAccept((e.target as HTMLInputElement).checked)} /> 采纳后跑验证评测</label>
          <label class="chip" title="验证通过率下降时自动回滚最近一次采纳并停"><input type="checkbox" checked=${autoRollback} onChange=${(e: Event) => setAutoRollback((e.target as HTMLInputElement).checked)} /> 验证掉分自动回滚并停</label>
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
  return html`<${Panel} title="历史运行" hint="落盘在 .workspace/platform/loop-runs/；新在前 · 点一行看那次闭环的完整时间线">
    ${
      runs.length === 0
        ? html`<${Empty} title="还没有运行记录" hint="启动一次在线闭环，这里会出现每一轮的阶段、报告与成本。" />`
        : html`<div class="table-wrap"><table class="tbl">
          <thead><tr><th>id</th><th>状态</th><th>轮次</th><th>采纳</th><th>成本</th><th>启动人</th><th>开始</th><th>结束</th></tr></thead>
          <tbody>
            ${runs.map(
              (r) => html`<tr
                class="click"
                onClick=${() => navigate(`#/loop/${encodeURIComponent(r.id)}`)}
              >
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
