/** 基准跑分列表页：最新一次跑分榜 / 发起表单 / 历史记录 */
import { useEffect, useState } from 'preact/hooks';
import { api, toast } from '../api.js';
import { Loadable } from '../common.js';
import { useResource } from '../context.js';
import { when } from '../format.js';
import { html } from '../html.js';
import { fetchSession, writeJson } from '../ops-api.js';
import { OpsError } from '../ops-ui.js';
import { navigate } from '../router.js';
import { Empty, Panel, Pill } from '../ui.js';
import {
  BENCH_STATUS_KIND,
  BENCH_STATUS_LABEL,
  type BenchListResponse,
  type BenchRun,
  Leaderboard,
  RunCards,
  runBadges,
  runCostText,
} from './bench-parts.js';

export function BenchView() {
  const [nonce, setNonce] = useState(0);
  const res = useResource(() => api<BenchListResponse>('/api/benchmark?limit=20'), [nonce]);
  const sess = useResource(() => fetchSession().catch(() => null), [nonce]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const bump = (): void => setNonce((n) => n + 1);
  useEffect(() => {
    const t = setInterval(() => setNonce((n) => n + 1), 2500);
    return () => clearInterval(t);
  }, []);
  const session = sess.data ?? null;
  const canOperate =
    session === null || session.authenticated === true || session.authEnabled === false;
  const cancel = async (run: BenchRun): Promise<void> => {
    if (run.jobId === undefined) return;
    setBusyId(run.id);
    setError(null);
    try {
      await writeJson('POST', `/api/jobs/${encodeURIComponent(run.jobId)}/cancel`, {});
      toast('已请求取消跑分');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
      bump();
    }
  };
  return html`<${Loadable}
    res=${res}
    render=${(d: BenchListResponse) => {
      const latest = d.runs[0];
      return html`<div class="stack">
        <${OpsError} error=${error} />
        ${
          latest === undefined
            ? html`<${Panel} title="基准跑分" hint="同一套冻结用例上，多个模型 / agent 同台跑分">
              <${Empty}
                title="还没有跑分记录"
                hint="用下面的表单发起，或在终端跑 harness benchmark"
                cmd="harness benchmark --models 模型A,模型B"
              />
            </${Panel}>`
            : html`<${LatestPanel}
              run=${latest}
              canOperate=${canOperate}
              busy=${busyId === latest.id}
              onCancel=${() => void cancel(latest)}
            />`
        }
        <${StartPanel} canOperate=${canOperate} onStarted=${bump} />
        <${HistoryPanel} runs=${d.runs} invalid=${d.invalid} />
      </div>`;
    }}
  />`;
}

function LatestPanel({
  run,
  canOperate,
  busy,
  onCancel,
}: {
  run: BenchRun;
  canOperate: boolean;
  busy: boolean;
  onCancel: () => void;
}) {
  return html`<${Panel}
    title=${`最新跑分 · ${run.id}`}
    hint=${`发起于 ${when(run.createdAt)} · 由 ${run.requestedBy}${
      run.finishedAt !== undefined ? ` · 结束于 ${when(run.finishedAt)}` : ''
    }`}
    badges=${runBadges(run)}
    actions=${html`<div class="chips">
      ${
        run.status === 'running' && run.jobId !== undefined
          ? html`<button class="ghost" disabled=${busy || !canOperate} onClick=${onCancel}>
            ${busy ? '取消中…' : '取消跑分'}
          </button>`
          : null
      }
      <a class="chip" href=${`#/benchmark/${encodeURIComponent(run.id)}`}>跑分详情 →</a>
    </div>`}
  >
    <${RunCards} run=${run} />
    ${
      run.error !== undefined
        ? html`<div class="mt10">
          <${Pill} text="原因" kind="bad" /><span class="ops-cell bad"> ${run.error}</span>
        </div>`
        : null
    }
    <div class="mt10"><${Leaderboard} run=${run} /></div>
  </${Panel}>`;
}

function csv(s: string): string[] {
  return s
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x !== '');
}

function StartPanel({ canOperate, onStarted }: { canOperate: boolean; onStarted: () => void }) {
  const [models, setModels] = useState('');
  const [agents, setAgents] = useState('');
  const [only, setOnly] = useState('');
  const [repeat, setRepeat] = useState('');
  const [concurrency, setConcurrency] = useState('');
  const [judge, setJudge] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async (): Promise<void> => {
    const params: Record<string, unknown> = {};
    const ms = csv(models);
    if (ms.length > 0) params.models = ms;
    const as = csv(agents);
    if (as.length > 0) params.agents = as;
    const on = csv(only);
    if (on.length > 0) params.only = on;
    if (repeat.trim() !== '') params.repeat = Number(repeat);
    if (concurrency.trim() !== '') params.concurrency = Number(concurrency);
    if (judge.trim() !== '') params.judge = judge.trim();
    setBusy(true);
    setError(null);
    try {
      const r = await writeJson<{ job: { id: string } }>('POST', '/api/benchmark', params);
      toast(`已提交跑分任务 ${r.job.id}`);
      onStarted();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return html`<${Panel}
    title="发起基准跑分"
    hint="冻结当前用例集，逐臂串行跑同一套用例（落到操作台任务队列，同类型不并发）；各臂共用同一个判官"
  >
    <div class="ops-form">
      <label>
        <span>候选模型（逗号分隔；留空 = 工程默认模型）</span>
        <input
          type="text"
          placeholder="例如 claude-sonnet-4-5,claude-haiku-4-5"
          value=${models}
          onInput=${(e: Event) => setModels((e.target as HTMLInputElement).value)}
        />
      </label>
      <label>
        <span>候选 agent（逗号分隔；多 agent 工程必填）</span>
        <input
          type="text"
          placeholder="例如 main,backup"
          value=${agents}
          onInput=${(e: Event) => setAgents((e.target as HTMLInputElement).value)}
        />
      </label>
      <label>
        <span>只跑这些用例（逗号分隔；留空 = 全部）</span>
        <input
          type="text"
          value=${only}
          onInput=${(e: Event) => setOnly((e.target as HTMLInputElement).value)}
        />
      </label>
      <label>
        <span>每用例采样次数（≥2 才有 95% 区间）</span>
        <input
          type="text"
          placeholder="1"
          value=${repeat}
          onInput=${(e: Event) => setRepeat((e.target as HTMLInputElement).value)}
        />
      </label>
      <label>
        <span>并发（留空 = 套件默认）</span>
        <input
          type="text"
          value=${concurrency}
          onInput=${(e: Event) => setConcurrency((e.target as HTMLInputElement).value)}
        />
      </label>
      <label>
        <span>判官模型（留空 = 不开判官）</span>
        <input
          type="text"
          placeholder="所有 arm 共用同一个判官模型名"
          value=${judge}
          onInput=${(e: Event) => setJudge((e.target as HTMLInputElement).value)}
        />
      </label>
      <button class="ghost primary" disabled=${busy || !canOperate} onClick=${() => void start()}>
        ${busy ? '提交中…' : '发起跑分'}
      </button>
    </div>
    ${
      !canOperate
        ? html`<div class="hint mt8">需要先登录：<a href="#/ops">到操作台登录</a>（会话 cookie + CSRF 后即可发起）</div>`
        : null
    }
    <${OpsError} error=${error} />
  </${Panel}>`;
}

function HistoryPanel({
  runs,
  invalid,
}: {
  runs: readonly BenchRun[];
  invalid: readonly { readonly name: string; readonly reason: string }[];
}) {
  return html`<${Panel}
    title="历史跑分"
    hint="落盘在 .workspace/benchmarks/；新在前 · 点一行看完整跑分榜与逐用例矩阵"
  >
    ${
      invalid.length > 0
        ? html`<div class="chips mt8">
          <${Pill} text=${`${invalid.length} 个文件读不了`} kind="bad" />
          <span class="hint">${invalid.map((x) => `${x.name}（${x.reason}）`).join('；')}</span>
        </div>`
        : null
    }
    ${
      runs.length === 0
        ? html`<${Empty}
          title="还没有跑分记录"
          hint="发起一次跑分，或在终端跑 harness benchmark；每次跑分的榜单都会留在这里。"
        />`
        : html`<div class="table-wrap"><table class="tbl">
          <thead>
            <tr>
              <th>id</th>
              <th>状态</th>
              <th>用例</th>
              <th>arm</th>
              <th>最佳</th>
              <th>成本</th>
              <th>发起人</th>
              <th>开始</th>
              <th>结束</th>
            </tr>
          </thead>
          <tbody>
            ${runs.map((r) => {
              const best = r.results.find((x) => x.id === r.bestArm);
              return html`<tr class="click" onClick=${() => navigate(`#/benchmark/${encodeURIComponent(r.id)}`)}>
                <td class="name">${r.id}</td>
                <td>
                  <${Pill}
                    text=${BENCH_STATUS_LABEL[r.status] ?? r.status}
                    kind=${BENCH_STATUS_KIND[r.status] ?? ''}
                  />
                </td>
                <td>${r.cases.length}</td>
                <td class="nowrap">${r.results.length} / ${r.arms.length}</td>
                <td class="nowrap">${best?.label ?? '—'}</td>
                <td class="mono">${runCostText(r)}</td>
                <td>${r.requestedBy}</td>
                <td class="nowrap">${when(r.createdAt)}</td>
                <td class="nowrap">${when(r.finishedAt)}</td>
              </tr>`;
            })}
          </tbody>
        </table></div>`
    }
  </${Panel}>`;
}
