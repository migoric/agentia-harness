/** 操作台 · 审计：谁在什么时候通过 web 做了什么（append-only actions.jsonl） */
import { api } from '../api.js';
import { Loadable } from '../common.js';
import { useResource } from '../context.js';
import { when } from '../format.js';
import { html } from '../html.js';
import { Panel, Pill } from '../ui.js';

interface AuditEntry {
  readonly at: string;
  readonly user: string;
  readonly role: string;
  readonly via: string;
  readonly action: string;
  readonly target?: string;
  readonly ok: boolean;
  readonly detail?: unknown;
}

export function OpsAuditView() {
  const res = useResource(
    () =>
      api<{ total: number; entries: readonly AuditEntry[]; badLines: number }>(
        '/api/audit?limit=200',
      ),
    [],
  );
  return html`<${Panel} title="操作审计" hint=".workspace/audit/actions.jsonl（只追加；写失败不改业务结果，但会记 stderr）">
    <${Loadable}
      res=${res}
      render=${(d: { total: number; entries: readonly AuditEntry[]; badLines: number }) =>
        html`<div>
          <div class="chips">
            <${Pill} text=${`共 ${d.total} 条`} />
            ${d.badLines > 0 ? html`<${Pill} text=${`${d.badLines} 行读不出来`} kind="warn" />` : null}
          </div>
          ${
            d.entries.length === 0
              ? html`<div class="empty"><div class="big">还没有操作记录</div></div>`
              : html`<div class="table-wrap mt10"><table class="tbl">
                <thead>
                  <tr><th>时间</th><th>用户</th><th>角色</th><th>途径</th><th>动作</th><th>目标</th><th>结果</th><th>明细</th></tr>
                </thead>
                <tbody>
                  ${[...d.entries].reverse().map(
                    (e) => html`<tr>
                      <td class="nw">${when(e.at)}</td>
                      <td class="name">${e.user}</td>
                      <td class="mono">${e.role}</td>
                      <td class="mono">${e.via}</td>
                      <td class="mono">${e.action}</td>
                      <td class="name">${e.target ?? '—'}</td>
                      <td><${Pill} text=${e.ok ? 'ok' : 'failed'} kind=${e.ok ? 'ok' : 'bad'} /></td>
                      <td><div class="ops-cell">${e.detail === undefined ? '' : JSON.stringify(e.detail)}</div></td>
                    </tr>`,
                  )}
                </tbody>
              </table></div>`
          }
        </div>`}
    />
  </${Panel}>`;
}
