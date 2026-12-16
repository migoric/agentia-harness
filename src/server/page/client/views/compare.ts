/** 对比：两份报告之间，哪些用例翻了面 */
import { api } from '../api.js';
import { Loadable, Toolbar, ToolbarGrow, ToolbarHint } from '../common.js';
import { useResource } from '../context.js';
import { pct, tok, when } from '../format.js';
import { Fragment, html } from '../html.js';
import { navigate } from '../router.js';
import type { CompareResponse, ReportListResponse } from '../types.js';
import { Card, Cards, Empty, Panel, Pill, Table } from '../ui.js';
import { EvidenceTabs } from './evidence-parts.js';

function Pickers({
  list,
  data,
}: {
  list: readonly ReportListResponse['reports'][number][];
  data: CompareResponse;
}) {
  const change = (which: 'a' | 'b', value: string): void => {
    const a = which === 'a' ? value : (data.a?.name ?? '');
    const b = which === 'b' ? value : (data.b?.name ?? '');
    navigate(`#/compare?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`);
  };
  const picker = (label: string, which: 'a' | 'b', current: string | undefined) => html`
    <label class="picker">
      <span class="hint">${label}</span>
      <select
        class="ghost select"
        value=${current ?? ''}
        onChange=${(e: Event) => change(which, (e.target as HTMLSelectElement).value)}
      >
        ${list.map(
          (r) => html`<option value=${r.name} key=${r.name}>
            ${r.name} · ${pct(r.passRate)}
          </option>`,
        )}
      </select>
    </label>`;
  return html`<${Fragment}>
    ${picker('基准', 'a', data.a?.name)}
    ${picker('候选', 'b', data.b?.name)}
  </${Fragment}>`;
}

function FlipTable({ data }: { data: CompareResponse }) {
  const changed = data.cases.filter((c) => c.a !== c.b);
  if (changed.length === 0) {
    return html`<${Panel}
      title="逐用例翻面"
      hint=${`${data.cases.length} 条用例，0 条结果变了`}
    >
      <${Empty}
        title="两份报告的用例结果完全一致"
        hint="没有翻面的用例。看通过率是否变了 —— 那说明用例集本身不同。"
      />
    </${Panel}>`;
  }
  const face = (v: boolean | null) =>
    v === null
      ? html`<${Pill} text="缺席" kind="warn" />`
      : html`<${Pill} text=${v ? '通过' : '失败'} kind=${v ? 'ok' : 'bad'} />`;
  const delta = (c: CompareResponse['cases'][number]) => {
    if (c.a === true && c.b === false) return html`<${Pill} text="退步" kind="bad" />`;
    if (c.a === false && c.b === true) return html`<${Pill} text="修好" kind="ok" />`;
    return html`<${Pill} text="新入/退出" kind="ok" />`;
  };
  return html`<${Panel}
    title="逐用例翻面"
    hint=${`${data.cases.length} 条用例，${data.changed} 条结果变了`}
    flush=${true}
  >
    <${Table}
      className="flip"
      headers=${['用例', 'A', 'B', '变化']}
      rows=${changed.map((c) => [{ text: c.name, cls: 'name' }, face(c.a), face(c.b), delta(c)])}
    />
  </${Panel}>`;
}

export function CompareView({ q }: { q: Readonly<Record<string, string>> }) {
  const a = q.a ?? '';
  const b = q.b ?? '';
  const res = useResource(async () => {
    const params: string[] = [];
    if (a) params.push(`a=${encodeURIComponent(a)}`);
    if (b) params.push(`b=${encodeURIComponent(b)}`);
    const [list, data] = await Promise.all([
      api<ReportListResponse>('/api/reports?limit=100'),
      api<CompareResponse>(`/api/compare${params.length ? `?${params.join('&')}` : ''}`),
    ]);
    return { list: list.reports, data };
  }, [a, b]);

  return html`<${Loadable}
    res=${res}
    render=${({ list, data }: { list: ReportListResponse['reports']; data: CompareResponse }) => {
      if (!data.a || !data.b) {
        return html`<${Fragment}>
          <${EvidenceTabs} active="compare" />
          <${Toolbar}>
            <${Pickers} list=${list} data=${data} />
          </${Toolbar}>
          <${Empty}
            title="至少需要两份报告才能对比"
            hint="先跑两次评测，或从评测列表里点进来。"
            action=${{ label: '去发起评测', href: '#/ops/jobs' }}
          />
        </${Fragment}>`;
      }
      const diff = (data.b.passRate - data.a.passRate) * 100;
      return html`<${Fragment}>
        <${EvidenceTabs} active="compare" />
        <${Toolbar}>
          <${Pickers} list=${list} data=${data} />
          <${ToolbarGrow} />
          <${ToolbarHint} text="A → B：绿 = 修好，红 = 退步" />
        </${Toolbar}>
        <${Cards}>
          <${Card}
            label="A 基准"
            value=${pct(data.a.passRate)}
            hint=${`${data.a.passed}/${data.a.total} · ${when(data.a.finishedAt)}`}
          />
          <${Card}
            label="B 候选"
            value=${pct(data.b.passRate)}
            hint=${`${data.b.passed}/${data.b.total} · ${when(data.b.finishedAt)}`}
          />
          <${Card}
            label="通过率变化"
            value=${`${diff >= 0 ? '+' : ''}${diff.toFixed(1)}pt`}
            hint=${diff >= 0 ? '变好了' : '退步了'}
            tone=${diff > 0 ? 'ok' : diff < 0 ? 'bad' : ''}
          />
          <${Card}
            label="翻面用例"
            value=${String(data.changed)}
            hint="A→B 结果不同的条数"
            tone=${data.changed > 0 ? 'warn' : 'ok'}
          />
          <${Card}
            label="token 差"
            value=${`${data.b.tokens - data.a.tokens >= 0 ? '+' : ''}${tok(data.b.tokens - data.a.tokens)}`}
            hint=${`A ${tok(data.a.tokens)} → B ${tok(data.b.tokens)}`}
          />
        </${Cards}>
        <${FlipTable} data=${data} />
      </${Fragment}>`;
    }}
  />`;
}
