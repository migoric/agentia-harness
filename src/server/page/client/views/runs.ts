/** 评测列表：新的在前，支持文本搜索与只看未全过 */
import { api } from '../api.js';
import { Loadable, Toolbar, ToolbarGrow, ToolbarHint } from '../common.js';
import { useResource } from '../context.js';
import { money, pct, sampledRun, tok, when } from '../format.js';
import { Fragment, html } from '../html.js';
import { Icon } from '../icons.js';
import { navigate } from '../router.js';
import type { ReportListResponse } from '../types.js';
import { Empty, Panel, Table } from '../ui.js';
import { EvidenceTabs } from './evidence-parts.js';

export function RunsView({ q }: { q: Readonly<Record<string, string>> }) {
  const onlyFailed = q.onlyFailed === '1';
  const text = q.q ?? '';
  const res = useResource(() => {
    const qs: string[] = [];
    if (text) qs.push(`q=${encodeURIComponent(text)}`);
    if (onlyFailed) qs.push('onlyFailed=1');
    qs.push('limit=100');
    return api<ReportListResponse>(`/api/reports?${qs.join('&')}`);
  }, [text, onlyFailed]);

  return html`<${Loadable}
    res=${res}
    render=${(data: ReportListResponse) => {
      const anySampled = data.reports.some((r) => sampledRun(r));
      return html`<${Fragment}>
        <${EvidenceTabs} active="runs" />
        <${Toolbar}>
          <div class="chips">
            <button
              class="chip"
              aria-pressed=${!onlyFailed && !text ? 'true' : 'false'}
              onClick=${() => navigate('#/runs')}
            >全部${onlyFailed || text ? '' : ` (${data.total})`}</button>
            <button
              class="chip"
              aria-pressed=${onlyFailed ? 'true' : 'false'}
              onClick=${() =>
                navigate(`#/runs?onlyFailed=1${text ? `&q=${encodeURIComponent(text)}` : ''}`)}
            >只看未全过</button>
            ${
              text
                ? html`<button
                  class="chip active-filter"
                  title="点掉这个筛选"
                  onClick=${() => navigate(`#/runs${onlyFailed ? '?onlyFailed=1' : ''}`)}
                >搜索：${text} ×</button>`
                : null
            }
          </div>
          <${ToolbarGrow} />
          <${ToolbarHint} text=${`共 ${data.total} 份`} />
          <button class="ghost" onClick=${() => navigate('#/compare')}>
            <${Icon} name="compare" size=${14} /> 对比最近两次
          </button>
        </${Toolbar}>

        ${
          data.invalid && data.invalid.length > 0
            ? html`<${Panel}
              title=${`有 ${data.invalid.length} 份报告读不动`}
              hint="原件仍在磁盘上，看板不会替它编一个摘要"
            >
              <ul class="invalid-list">
                ${data.invalid.map(
                  (i) => html`<li><span class="mono">${i.name}</span> —— ${i.reason}</li>`,
                )}
              </ul>
            </${Panel}>`
            : null
        }

        <${Panel}
          title="评测报告"
          hint=${`新的在前 · 点一行看逐条用例${anySampled ? ' · 有采样的报告按次数计率' : ''}`}
          flush=${true}
        >
          ${
            data.reports.length === 0
              ? html`<${Empty}
                title="没有匹配的报告"
                hint=${onlyFailed ? '所有报告都全过了 —— 这是好消息。' : '评测报告落在 .workspace/reports/'}
                action=${onlyFailed ? undefined : { label: '去发起评测', href: '#/ops/jobs' }}
              />`
              : html`<${Table}
                headers=${[
                  { label: '报告' },
                  { label: '通过率', cls: 'num' },
                  { label: '用例', cls: 'num' },
                  { label: 'token', cls: 'num' },
                  { label: '成本', cls: 'num' },
                  { label: 'agent / 模型' },
                  { label: '时间', cls: 'num' },
                ]}
                rows=${data.reports.map((r) => [
                  { text: r.name, cls: 'name nw' },
                  {
                    text: `${pct(r.passRate)}${r.passRate >= 1 ? ' ✓' : ''}`,
                    cls: `num ${r.passRate >= 1 ? 'ok' : r.passRate >= 0.6 ? '' : 'bad'}`,
                  },
                  { text: `${r.passed}/${r.total}`, cls: 'num' },
                  { text: tok(r.tokens), cls: 'num' },
                  { text: money(r.costUsd), cls: 'num' },
                  { text: `${r.agent || '—'} · ${r.model || '—'}`, cls: 'muted spread' },
                  { text: when(r.finishedAt), cls: 'num muted' },
                ])}
                onRow=${(i: number) =>
                  navigate(`#/runs/${encodeURIComponent(data.reports[i]?.name ?? '')}`)}
              />`
          }
        </${Panel}>
      </${Fragment}>`;
    }}
  />`;
}
