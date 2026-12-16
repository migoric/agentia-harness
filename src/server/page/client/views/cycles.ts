/** RSI 轮次列表与单轮详情：每轮提了什么、哪道门拦的、diff 长什么样 */
import { api } from '../api.js';
import { DetailHead, Loadable, Toolbar, ToolbarGrow, ToolbarHint } from '../common.js';
import { useResource } from '../context.js';
import { money, tok, when } from '../format.js';
import { Fragment, html } from '../html.js';
import { Icon } from '../icons.js';
import { navigate } from '../router.js';
import type { CycleDetail, CycleSummary } from '../types.js';
import { Card, Cards, DiffBlock, Empty, Panel, Pill, Table } from '../ui.js';
import { LoopBacklinks } from './backlinks.js';
import { EvidenceTabs } from './evidence-parts.js';

export function CyclesView() {
  const res = useResource(() => api<{ cycles: CycleSummary[] }>('/api/rsi/cycles?limit=200'), []);
  return html`<${Loadable}
    res=${res}
    render=${(data: { cycles: CycleSummary[] }) => {
      const accepted = data.cycles.filter((c) => c.accepted > 0);
      return html`<${Fragment}>
        <${EvidenceTabs} active="cycles" />
        <${Toolbar}>
          <${ToolbarHint}
            text=${`${data.cycles.length} 轮 · 其中 ${accepted.length} 轮有采纳`}
          />
          <${ToolbarGrow} />
          <button class="ghost" onClick=${() => navigate('#/ledger')}>
            <${Icon} name="ledger" size=${14} /> 看决策账本
          </button>
        </${Toolbar}>
        <${Panel}
          title="RSI 轮次"
          hint="新的在前 · 点一行看那轮的提案与被拦的原因"
          flush=${data.cycles.length > 0}
        >
          ${
            data.cycles.length === 0
              ? html`<${Empty}
                title="还没有轮次记录"
                hint="RSI 每跑一轮会落一份 cycle 记录。"
                action=${{ label: '去在线闭环', href: '#/loop' }}
              />`
              : html`<${Table}
                headers=${[
                  { label: '轮次' },
                  { label: '时间', cls: 'num' },
                  { label: '验证', cls: 'num' },
                  { label: '采纳', cls: 'num' },
                  { label: '目标' },
                  { label: 'token', cls: 'num' },
                  { label: '成本', cls: 'num' },
                ]}
                rows=${data.cycles.map((c) => [
                  { text: `${c.cycleId}${c.dryRun ? ' · dry-run' : ''}`, cls: 'name nw' },
                  { text: when(c.at), cls: 'num muted nw' },
                  { text: c.verified, cls: 'num' },
                  { text: c.accepted, cls: `num${c.accepted > 0 ? ' ok' : ' muted'}` },
                  { text: c.targets.join(', ') || '—', cls: 'muted spread' },
                  {
                    text: c.tokens === undefined || c.tokens === null ? '—' : tok(c.tokens),
                    cls: 'num',
                  },
                  {
                    text: c.costUsd === undefined || c.costUsd === null ? '—' : money(c.costUsd),
                    cls: 'num',
                  },
                ])}
                onRow=${(i: number) =>
                  navigate(`#/cycles/${encodeURIComponent(data.cycles[i]?.cycleId ?? '')}`)}
              />`
          }
        </${Panel}>
      </${Fragment}>`;
    }}
  />`;
}

function VerifiedTable({
  rows,
}: {
  rows: readonly NonNullable<CycleDetail['verifiedDetail']>[number][];
}) {
  if (rows.length === 0) {
    return html`<${Empty}
      title="这一轮没有验证记录"
      hint="可能是预算先耗尽了 —— 看 stopReason。"
    />`;
  }
  return html`<div class="table-wrap">
    <table class="tbl">
      <thead>
        <tr>
          <th>提案</th>
          <th>目标</th>
          <th class="num">基线</th>
          <th class="num">候选</th>
          <th>结果</th>
          <th>门禁理由</th>
        </tr>
      </thead>
      <tbody>
        ${rows.map((v) => {
          const hasDiff = v.patch && (v.patch.before !== undefined || v.patch.after !== undefined);
          return html`<${Fragment}>
            <tr title=${v.prediction ? `当初的预测：${v.prediction}` : ''}>
              <td><span class="name">${v.proposalId}</span></td>
              <td class="muted">${v.target || '—'}</td>
              <td class="num">
                ${v.baseline ? `${v.baseline.passed}/${v.baseline.total}` : '—'}
              </td>
              <td class="num">${v.after ? `${v.after.passed}/${v.after.total}` : '—'}</td>
              <td><${Pill} text=${v.adopted ? '采纳' : '拒绝'} kind=${v.adopted ? 'ok' : 'bad'} /></td>
              <td class="muted">${v.gateReason || (v.adopted ? '—（已采纳）' : '—')}</td>
            </tr>
            ${
              hasDiff
                ? html`<tr class="diff-row">
                  <td colspan="6">
                    <${DiffBlock} before=${v.patch?.before} after=${v.patch?.after} />
                  </td>
                </tr>`
                : null
            }
          </${Fragment}>`;
        })}
      </tbody>
    </table>
  </div>`;
}

export function CycleView({ id }: { id: string }) {
  const res = useResource(
    () => api<{ cycle: CycleDetail }>(`/api/rsi/cycles/${encodeURIComponent(id)}`),
    [id],
  );
  return html`<${Loadable}
    res=${res}
    render=${({ cycle: c }: { cycle: CycleDetail }) => {
      const schema =
        typeof c.schemaVersion === 'number'
          ? c.schemaVersion
          : typeof c.schema === 'number'
            ? c.schema
            : '?';
      const meta = [
        c.at ? when(c.at) : '未记时间',
        c.dryRun ? 'dry-run（只验证不落盘）' : '真实轮次',
        c.shrink ? '简化轮' : '',
        `schema v${schema}`,
      ]
        .filter(Boolean)
        .join(' · ');
      const rows = c.verifiedDetail ?? [];
      return html`<${Fragment}>
        <${DetailHead}
          title=${c.cycleId}
          meta=${meta}
          backHref="#/cycles"
          backLabel="返回轮次"
        />
        <${LoopBacklinks} cycle=${c.cycleId} />
        <${Cards}>
          <${Card} label="验证提案" value=${c.verified} hint="这一轮试了几条改动" />
          <${Card}
            label="采纳"
            value=${c.accepted}
            hint=${c.acceptedIds.length ? c.acceptedIds.join(', ') : '一条都没采纳'}
            tone=${c.accepted > 0 ? 'ok' : ''}
          />
          <${Card}
            label="目标"
            value=${c.targets.length ? String(c.targets.length) : '—'}
            hint=${c.targets.join(', ') || ''}
          />
          <${Card}
            label="token"
            value=${c.tokens === null || c.tokens === undefined ? '—' : tok(c.tokens)}
          />
          <${Card}
            label="成本"
            value=${c.costUsd === null || c.costUsd === undefined ? '未知' : money(c.costUsd)}
          />
        </${Cards}>
        <${Panel}
          title="被验证的提案"
          hint="采纳 = 过了回归门；没采纳的那条会说明是哪道门拦的"
          flush=${rows.length > 0}
        >
          <${VerifiedTable} rows=${rows} />
        </${Panel}>
      </${Fragment}>`;
    }}
  />`;
}
