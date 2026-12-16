/** 发布账本面板与两条快捷动作（推送当前资产 / 回滚最近一次采纳，都落成 release 任务） */
import { useState } from 'preact/hooks';
import { api, toast } from '../api.js';
import { Loadable } from '../common.js';
import { useResource } from '../context.js';
import { when } from '../format.js';
import { html } from '../html.js';
import { writeJson } from '../ops-api.js';
import { OpsError } from '../ops-ui.js';
import { Empty, Panel, Pill } from '../ui.js';
import type { RemoteInfo } from './loop-parts.js';

export interface ReleaseView {
  readonly id: string;
  readonly at: string;
  readonly action: string;
  readonly variant?: string;
  readonly remoteUrl?: string;
  readonly digests?: Readonly<Record<string, string>>;
  readonly proposalId?: string;
  readonly proposalIds?: readonly string[];
  readonly note?: string;
}

interface ReleasesResponse {
  readonly releases: readonly ReleaseView[];
  readonly remote: RemoteInfo | null;
}

const RELEASE_ACTION: Readonly<Record<string, string>> = {
  publish: '发布',
  canary: '金丝雀',
  rollback: '回滚',
};

/** 发布账本 + 两条快捷动作：把当前资产推到远端、回滚最近一次采纳（都落成 release 任务） */
export function ReleasesPanel({
  nonce,
  canOperate,
  onChanged,
}: {
  nonce: number;
  canOperate: boolean;
  onChanged: () => void;
}) {
  const res = useResource(() => api<ReleasesResponse>('/api/releases'), [nonce]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const act = async (kind: 'publish' | 'rollback', remote: RemoteInfo | null): Promise<void> => {
    setBusy(kind);
    setError(null);
    try {
      const body =
        kind === 'publish'
          ? { action: 'publish', remote: {} }
          : { action: 'rollback', ...(remote !== null ? { remote: {} } : {}) };
      const r = await writeJson<{ job: { id: string } }>('POST', '/api/releases', body);
      toast(`已提交发布任务 ${r.job.id}（${RELEASE_ACTION[kind] ?? kind}）`);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  return html`<${Loadable}
    res=${res}
    render=${(d: ReleasesResponse) => html`<${Panel}
      title="发布账本"
      hint="每一次推到远端（发布 / 金丝雀 / 回滚）都记 .workspace/rsi/releases.json，带正文 digest 与提案 id"
      actions=${html`<div class="chips">
        <button class="ghost" disabled=${busy !== null || !canOperate || d.remote === null} onClick=${() => void act('publish', d.remote)}>
          ${busy === 'publish' ? '提交中…' : '推送当前资产到远端'}
        </button>
        <button class="ghost" disabled=${busy !== null || !canOperate} onClick=${() => void act('rollback', d.remote)}>
          ${busy === 'rollback' ? '提交中…' : '回滚最近一次采纳'}
        </button>
      </div>`}
    >
      <${OpsError} error=${error} />
      ${
        d.releases.length === 0
          ? html`<${Empty} title="还没有发布记录" hint="远端 rsi 采纳后会自动记一条；也可以点上方按钮推送或回滚。" />`
          : html`<div class="table-wrap"><table class="tbl">
            <thead><tr><th>id</th><th>时间</th><th>动作</th><th>槽</th><th>摘要 (digest)</th><th>提案</th><th>说明</th></tr></thead>
            <tbody>
              ${d.releases.map(
                (r) => html`<tr key=${r.id}>
                  <td class="name">${r.id}</td>
                  <td>${when(r.at)}</td>
                  <td><${Pill} text=${RELEASE_ACTION[r.action] ?? r.action} kind=${r.action === 'rollback' ? 'warn' : 'ok'} /></td>
                  <td>${r.variant ?? '已发布'}</td>
                  <td class="mono">${
                    Object.entries(r.digests ?? {})
                      .map(([t, v]) => `${t}=${v}`)
                      .join(' ') || '—'
                  }</td>
                  <td class="mono">${r.proposalId ?? ((r.proposalIds ?? []).join(', ') || '—')}</td>
                  <td>${r.note ?? '—'}</td>
                </tr>`,
              )}
            </tbody>
          </table></div>`
      }
    </${Panel}>`}
  />`;
}
