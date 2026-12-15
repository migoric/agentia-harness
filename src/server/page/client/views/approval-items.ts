/** 待批提案卡片（操作台审批页与在线闭环内嵌共用）：批准 / 拒绝 + 备注 + 所属闭环回链 */
import { useState } from 'preact/hooks';
import { toast } from '../api.js';
import { when } from '../format.js';
import { html } from '../html.js';
import { writeJson } from '../ops-api.js';
import { OpsError } from '../ops-ui.js';
import { DiffBlock, Pill } from '../ui.js';

export interface ApprovalView {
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

export function ApprovalItems({
  records,
  loopOf,
  onActed,
  hint,
}: {
  records: readonly ApprovalView[];
  /** 审批 id → 它所属的闭环运行 id（找不到就不显示回链） */
  loopOf?: ReadonlyMap<string, string>;
  onActed?: () => void;
  hint?: string | undefined;
}) {
  const [note, setNote] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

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
      onActed?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  return html`<div>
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
    ${hint !== undefined ? html`<div class="hint mt8">${hint}</div>` : null}
    ${
      records.length === 0
        ? html`<div class="empty"><div class="big">没有待批提案</div></div>`
        : html`<div class="stack mt10">${records.map((r) => {
            const loopId = loopOf?.get(r.id);
            return html`<div class="ops-approval">
              <div class="toolbar">
                <b class="mono">${r.id}</b>
                <${Pill} text=${r.target} kind="accent" />
                <${Pill} text=${`L${r.level}`} kind=${r.level >= 3 ? 'bad' : 'warn'} />
                ${r.stale ? html`<${Pill} text="文件已漂移" kind="bad" />` : null}
                ${
                  loopId !== undefined
                    ? html`<a class="chip" href=${`#/loop/${encodeURIComponent(loopId)}`}
                      >所属闭环 ${loopId}</a
                    >`
                    : null
                }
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
                r.proposal.patch?.before !== undefined || r.proposal.patch?.after !== undefined
                  ? html`<div class="ledger-diff">
                    <${DiffBlock}
                      before=${r.proposal.patch?.before ?? ''}
                      after=${r.proposal.patch?.after ?? ''}
                    />
                  </div>`
                  : null
              }
            </div>`;
          })}</div>`
    }
  </div>`;
}
