/** 决策账本：每一次采纳/拒绝的原文、原因与差异 */
import { api } from '../api.js';
import { Loadable, Toolbar, ToolbarGrow, ToolbarHint } from '../common.js';
import { useResource } from '../context.js';
import { Fragment, html } from '../html.js';
import { navigate } from '../router.js';
import type { CycleSummary, JournalPage } from '../types.js';
import { DiffBlock, Empty, Kv, Panel, type PillProps } from '../ui.js';
import { EvidenceTabs } from './evidence-parts.js';
import type { LoopResponse } from './loop-parts.js';

type Kind = '' | 'asset' | 'code';
type Status = '' | 'accepted' | 'rejected';

function FilterChips({ kind, status, data }: { kind: Kind; status: Status; data: JournalPage }) {
  const href = (k: Kind, s: Status): string => {
    const qs: string[] = [];
    if (k) qs.push(`kind=${k}`);
    if (s) qs.push(`status=${s}`);
    return `#/ledger${qs.length ? `?${qs.join('&')}` : ''}`;
  };
  const chip = (label: string, k: Kind, s: Status, on: boolean) => html`
    <button class="chip" aria-pressed=${on ? 'true' : 'false'} onClick=${() => navigate(href(k, s))}>
      ${label}
    </button>`;
  return html`<${Fragment}>
    ${chip('全部', kind, '', !kind && !status)}
    ${chip(`采纳 ${data.accepted}`, kind, 'accepted', status === 'accepted')}
    ${chip(`拒绝 ${data.rejected}`, kind, 'rejected', status === 'rejected')}
    <span class="hint sep">·</span>
    ${chip('文本资产', 'asset', status, kind === 'asset')}
    ${chip('代码补丁', 'code', status, kind === 'code')}
  </${Fragment}>`;
}

function Entry({
  e,
  cycleId,
  loopId,
}: {
  e: JournalPage['entries'][number];
  cycleId?: string;
  loopId?: string;
}) {
  const badges: PillProps[] = [
    {
      text: e.status === 'accepted' ? '采纳' : '拒绝',
      kind: e.status === 'accepted' ? 'ok' : 'bad',
    },
  ];
  if (e.reverted) badges.push({ text: '回滚记录', kind: 'warn' });
  if (e.ablated) badges.push({ text: '消融', kind: 'accent' });
  return html`<${Panel}
    title=${`#${e.seq + 1} · ${e.proposalId}`}
    hint=${new Date(e.at).toLocaleString()}
    badges=${badges}
  >
    <${Kv}
      pairs=${[
        ['目标', e.target],
        ['类型', e.kind === 'code' ? '代码补丁（L2）' : '文本资产（L1）'],
        [
          '资产指纹',
          `${(e.assetsBefore || '?').slice(0, 10)} → ${(e.assetsAfter || '?').slice(0, 10)}`,
        ],
      ]}
    />
    <div class="block">
      <b>采纳 / 拒绝的原因</b>
      <div class="pre-wrap">${e.reason}</div>
    </div>
    ${
      e.prediction
        ? html`<div class="block">
          <b>当初的预测</b>
          <div class="pre-wrap">${e.prediction}</div>
        </div>`
        : null
    }
    ${
      cycleId !== undefined || loopId !== undefined
        ? html`<div class="chips mt8">
          <span class="hint">关联</span>
          ${
            cycleId !== undefined
              ? html`<a class="chip" href=${`#/cycles/${encodeURIComponent(cycleId)}`}>轮次 ${cycleId}</a>`
              : null
          }
          ${
            loopId !== undefined
              ? html`<a class="chip" href=${`#/loop/${encodeURIComponent(loopId)}`}>闭环 ${loopId}</a>`
              : null
          }
        </div>`
        : null
    }
    <details class="ledger-diff">
      <summary>展开 before / after 差异</summary>
      <${DiffBlock} before=${e.before} after=${e.after} />
    </details>
  </${Panel}>`;
}

export function LedgerView({ q }: { q: Readonly<Record<string, string>> }) {
  const kind: Kind = q.kind === 'asset' || q.kind === 'code' ? q.kind : '';
  const status: Status = q.status === 'accepted' || q.status === 'rejected' ? q.status : '';
  const res = useResource(async () => {
    const qs = ['limit=200'];
    if (kind) qs.push(`kind=${kind}`);
    if (status) qs.push(`status=${status}`);
    const [data, cycles, loop] = await Promise.all([
      api<JournalPage>(`/api/rsi/journal?${qs.join('&')}`),
      api<{ cycles: readonly CycleSummary[] }>('/api/rsi/cycles?limit=200').catch(() => ({
        cycles: [] as readonly CycleSummary[],
      })),
      api<LoopResponse>('/api/loop').catch(() => null),
    ]);
    // 账本条目只有 proposalId：借轮次摘要（acceptedIds）反查轮次，再借闭环阶段反查闭环
    const cycleOf = new Map<string, string>();
    for (const c of cycles.cycles) for (const pid of c.acceptedIds) cycleOf.set(pid, c.cycleId);
    const loopOf = new Map<string, string>();
    for (const r of loop?.runs ?? []) {
      for (const s of r.stages) if (s.cycleId !== undefined) loopOf.set(s.cycleId, r.id);
    }
    return { data, cycleOf, loopOf };
  }, [kind, status]);

  return html`<${Loadable}
    res=${res}
    render=${({
      data,
      cycleOf,
      loopOf,
    }: {
      data: JournalPage;
      cycleOf: ReadonlyMap<string, string>;
      loopOf: ReadonlyMap<string, string>;
    }) => html`<${Fragment}>
      <${EvidenceTabs} active="ledger" />
      <${Toolbar}>
        <div class="chips"><${FilterChips} kind=${kind} status=${status} data=${data} /></div>
        <${ToolbarGrow} />
        <${ToolbarHint} text=${`共 ${data.total} 条 · append-only`} />
      </${Toolbar}>
      ${
        data.entries.length === 0
          ? html`<${Empty}
            title="账本为空"
            hint="每一条采纳/拒绝都会写一行，且永不改写。"
            action=${{ label: '去在线闭环', href: '#/loop' }}
          />`
          : html`<div class="stack">
            ${data.entries.map((e) => {
              const cycleId = cycleOf.get(e.proposalId);
              return html`<${Entry}
                e=${e}
                key=${e.seq}
                cycleId=${cycleId}
                loopId=${cycleId !== undefined ? loopOf.get(cycleId) : undefined}
              />`;
            })}
          </div>`
      }
    </${Fragment}>`}
  />`;
}
