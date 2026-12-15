/** 操作台 · 任务：提交 eval / rsi / regress / draft，轮询进度，可取消 */
import { useEffect, useState } from 'preact/hooks';
import { api, toast } from '../api.js';
import { Loadable } from '../common.js';
import { useResource } from '../context.js';
import { when } from '../format.js';
import { html } from '../html.js';
import { writeJson } from '../ops-api.js';
import { OpsError, StatusPill } from '../ops-ui.js';
import { Panel } from '../ui.js';

interface JobView {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly requestedBy: string;
  readonly params: Record<string, unknown>;
  readonly progress: {
    readonly stage: string;
    readonly message: string;
    readonly updatedAt: string;
  };
  readonly result?: { readonly ok: boolean; readonly summary: Record<string, unknown> };
  readonly error?: { readonly code: string; readonly message: string };
}

const KINDS: readonly (readonly [string, string])[] = [
  ['eval', '评测（eval）'],
  ['rsi', 'RSI 轮次（rsi）'],
  ['regress', '回归检查（regress）'],
  ['draft', '用例草稿（draft）'],
];

const TEMPLATES: Readonly<Record<string, string>> = {
  eval: '{\n  "only": ["a"]\n}',
  rsi: '{\n  "rounds": 1,\n  "dryRun": true\n}',
  regress: '{}',
  draft: '{\n  "cases": ["a"]\n}',
};

export function OpsJobsView() {
  const [nonce, setNonce] = useState(0);
  const [kind, setKind] = useState('eval');
  const [params, setParams] = useState(TEMPLATES.eval ?? '{}');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const res = useResource(() => api<{ jobs: readonly JobView[] }>('/api/jobs?limit=30'), [nonce]);

  // 任务在后台跑：2 秒轮询一次列表（useResource 保留旧数据，刷新时不闪骨架）
  useEffect(() => {
    const t = setInterval(() => setNonce((n) => n + 1), 2000);
    return () => clearInterval(t);
  }, []);

  const submit = async (): Promise<void> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(params);
    } catch (e) {
      setError(`params 不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      setError('params 必须是 JSON 对象');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await writeJson<{ job: JobView }>('POST', '/api/jobs', {
        kind,
        params: parsed,
      });
      toast(`已提交 ${r.job.kind}：${r.job.id}`);
      setNonce((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const cancel = async (id: string): Promise<void> => {
    try {
      await writeJson('POST', `/api/jobs/${encodeURIComponent(id)}/cancel`, {});
      toast('已请求取消');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e));
    }
    setNonce((n) => n + 1);
  };

  return html`<div class="stack">
    <${Panel} title="提交任务" hint="与 /v1/run 共享同一条串行队列；执行时持工作区锁（与 rsi --watch 互斥）">
      <div class="ops-form">
        <label>
          <span>类型</span>
          <select
            class="select"
            value=${kind}
            onChange=${(e: Event) => {
              const k = (e.target as HTMLSelectElement).value;
              setKind(k);
              setParams(TEMPLATES[k] ?? '{}');
            }}
          >
            ${KINDS.map(([k, label]) => html`<option value=${k}>${label}</option>`)}
          </select>
        </label>
        <label class="wide">
          <span>参数（JSON 对象；键名与 CLI 旋钮一致，未知键会被拒）</span>
          <textarea
            class="mono-area"
            rows=${5}
            value=${params}
            onInput=${(e: Event) => setParams((e.target as HTMLTextAreaElement).value)}
          />
        </label>
        <button class="ghost primary" disabled=${busy} onClick=${() => void submit()}>
          ${busy ? '提交中…' : '提交任务'}
        </button>
      </div>
      <${OpsError} error=${error} />
      <div class="hint mt10">
        eval 可用 only / repeat / keepTraces / judge / maxCostUsd / maxTokens / noHistory；rsi 可用 rounds /
        maxModes / maxVerify / dryRun / noPromote / knobs / requireApproval / maxCostUsd / maxTokens
      </div>
    </${Panel}>

    <${Panel} title="最近任务" hint="记录落盘在 .workspace/jobs/，重启后仍在；重启时未完成的任务标 job.interrupted">
      <${Loadable}
        res=${res}
        render=${(d: { jobs: readonly JobView[] }) =>
          d.jobs.length === 0
            ? html`<div class="empty"><div class="big">还没有任务</div></div>`
            : html`<div class="table-wrap"><table class="tbl">
                <thead>
                  <tr><th>id</th><th>类型</th><th>状态</th><th>进度</th><th>提交人</th><th>结果</th><th></th></tr>
                </thead>
                <tbody>
                  ${d.jobs.map(
                    (j) => html`<tr>
                      <td class="name">${j.id}</td>
                      <td class="mono">${j.kind}</td>
                      <td><${StatusPill} status=${j.status} /></td>
                      <td>
                        <div class="ops-cell">${j.progress.message}</div>
                        <div class="hint">${when(j.progress.updatedAt)}</div>
                      </td>
                      <td>${j.requestedBy}</td>
                      <td>
                        ${
                          j.error !== undefined
                            ? html`<div class="ops-cell bad">${j.error.code}：${j.error.message}</div>`
                            : j.result !== undefined
                              ? html`<div class="ops-cell ${j.result.ok ? 'ok' : 'bad'}">
                                ${JSON.stringify(j.result.summary).slice(0, 160)}
                              </div>`
                              : html`<span class="hint">—</span>`
                        }
                      </td>
                      <td>
                        ${
                          j.status === 'queued' || j.status === 'running'
                            ? html`<button class="ghost" onClick=${() => void cancel(j.id)}>取消</button>`
                            : null
                        }
                      </td>
                    </tr>`,
                  )}
                </tbody>
              </table></div>`}
      />
    </${Panel}>
  </div>`;
}
