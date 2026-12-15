/** 操作台 · 审批：待批提案列表 / 批准 / 拒绝（复用 CLI 的 acceptManually + 工作区锁） */
import { useContext, useState } from 'preact/hooks';
import { api, toast } from '../api.js';
import { Loadable } from '../common.js';
import { AppContext, useResource } from '../context.js';
import { when } from '../format.js';
import { html } from '../html.js';
import { writeJson } from '../ops-api.js';
import { OpsError } from '../ops-ui.js';
import { DiffBlock, Panel, Pill } from '../ui.js';

interface ApprovalView {
  readonly id: string;
  readonly at: string;
  readonly target: string;
  readonly level: number;
  readonly reason: string;
  readonly file: string;
  readonly stale: boolean;
  readonly proposal: {
    readonly rationale?: string;
    readonly patch?: {
      readonly before?: string | null;
      readonly after?: string | null;
      readonly settings?: Record<string, unknown>;
    };
  };
}

export function OpsApprovalsView() {
  const { refresh } = useContext(AppContext);
  const [note, setNote] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const res = useResource(
    () =>
      api<{
        records: readonly ApprovalView[];
        corrupt: number;
        workerRunning: boolean;
      }>('/api/approvals'),
    [],
  );

  const act = async (id: string, action: 'accept' | 'reject'): Promise<void> => {
    setBusyId(id);
    setError(null);
    try {
      await writeJson(
        'POST',
        `/api/approvals/${encodeURIComponent(id)}/${action}`,
        action === 'accept' ? { note } : { reason: note },
      );
      toast(action === 'accept' ? `已批准并落盘：${id}` : `已拒绝：${id}`);
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  return html`<div class="stack">
    <${Panel}
      title="待批提案"
      hint="rsi --require-approval 拦下的变更：批准会走与 CLI 相同的落盘函数与工作区锁"
    >
      <div class="ops-form">
        <label class="wide">
          <span>备注（批准/拒绝时写入审计）</span>
          <input
            type="text"
            value=${note}
            placeholder="可选：为什么批准 / 拒绝"
            onInput=${(e: Event) => setNote((e.target as HTMLInputElement).value)}
          />
        </label>
      </div>
      <${OpsError} error=${error} />
      <${Loadable}
        res=${res}
        render=${(d: {
          records: readonly ApprovalView[];
          corrupt: number;
          workerRunning: boolean;
        }) =>
          html`<div class="mt10">
            ${
              d.workerRunning
                ? html`<div class="chips"><${Pill} text="worker 正在运行（审批会等工作区锁）" kind="warn" /></div>`
                : null
            }
            ${
              d.corrupt > 0
                ? html`<div class="chips"><${Pill} text=${`${d.corrupt} 条坏记录被跳过`} kind="bad" /></div>`
                : null
            }
            ${
              d.records.length === 0
                ? html`<div class="empty"><div class="big">没有待批提案</div></div>`
                : html`<div class="stack">${d.records.map(
                    (r) => html`<div class="ops-approval">
                    <div class="toolbar">
                      <b class="mono">${r.id}</b>
                      <${Pill} text=${r.target} kind="accent" />
                      <${Pill} text=${`L${r.level}`} kind=${r.level >= 3 ? 'bad' : 'warn'} />
                      ${r.stale ? html`<${Pill} text="文件已漂移" kind="bad" />` : null}
                      <span class="hint">${r.file} · ${when(r.at)}</span>
                      <div class="grow"></div>
                      <button
                        class="ghost primary"
                        disabled=${r.stale || busyId !== null}
                        onClick=${() => void act(r.id, 'accept')}
                      >批准</button>
                      <button
                        class="ghost"
                        disabled=${busyId !== null}
                        onClick=${() => void act(r.id, 'reject')}
                      >拒绝</button>
                    </div>
                    <div class="hint mt8">门理由：${r.reason}</div>
                    ${
                      r.proposal.rationale
                        ? html`<div class="hint">提案理由：${r.proposal.rationale}</div>`
                        : null
                    }
                    ${
                      r.proposal.patch?.before !== undefined ||
                      r.proposal.patch?.after !== undefined
                        ? html`<div class="ledger-diff">
                          <${DiffBlock}
                            before=${r.proposal.patch?.before ?? ''}
                            after=${r.proposal.patch?.after ?? ''}
                          />
                        </div>`
                        : null
                    }
                  </div>`,
                  )}</div>`
            }
          </div>`}
      />
    </${Panel}>
  </div>`;
}
