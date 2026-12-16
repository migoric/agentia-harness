/**
 * 无业务判断的展示原语：面板、指标卡、表格、状态标记、空状态、diff。
 *
 * 数字口径（通过率怎么算、成本未知怎么显示）留在 format.ts / 视图里；
 * 这里只负责把读数摆整齐。
 */
import { lineDiff } from './format.js';
import { type ComponentChildren, html } from './html.js';

export interface PillProps {
  readonly text: string;
  readonly kind?: 'ok' | 'bad' | 'warn' | 'accent' | '';
}

export function Pill({ text, kind = '' }: PillProps) {
  return html`<span class="pill ${kind}">${text}</span>`;
}

export function Bar({ rate }: { rate: number }) {
  const cls = rate >= 1 ? '' : rate >= 0.6 ? 'warn' : 'bad';
  const w = Math.max(2, Math.min(100, rate * 100));
  return html`<div class="bar ${cls}"><i style=${{ width: `${w}%` }}></i></div>`;
}

export function Panel({
  title,
  hint,
  badges,
  actions,
  flush,
  children,
}: {
  title: string;
  hint?: string;
  badges?: readonly PillProps[];
  actions?: ComponentChildren;
  flush?: boolean;
  children?: ComponentChildren;
}) {
  return html`<section class="panel">
    <header class="panel-head">
      <div class="panel-title">
        <h2>${title}</h2>
        ${badges?.map((b) => html`<${Pill} text=${b.text} kind=${b.kind ?? ''} />`)}
      </div>
      ${hint ? html`<span class="hint">${hint}</span>` : null}
      <div class="grow"></div>
      ${actions}
    </header>
    <div class=${flush ? 'panel-body flush' : 'panel-body'}>${children}</div>
  </section>`;
}

export function Card({
  label,
  value,
  hint,
  tone = '',
  mono = true,
}: {
  label: string;
  value: ComponentChildren;
  hint?: string;
  tone?: '' | 'ok' | 'warn' | 'bad' | 'accent';
  mono?: boolean;
}) {
  const text = typeof value === 'string' ? value : '';
  const cls = [tone, mono ? '' : 'plain', text.length >= 10 ? 'hash' : '']
    .filter(Boolean)
    .join(' ');
  return html`<div class="card ${tone}">
    <div class="k">${label}</div>
    <div class="v ${cls}" title=${text}>${value}</div>
    ${hint ? html`<div class="h">${hint}</div>` : null}
  </div>`;
}

export function Cards({ children }: { children: ComponentChildren }) {
  return html`<div class="cards">${children}</div>`;
}

export type Cell =
  | ComponentChildren
  | {
      readonly text: ComponentChildren;
      readonly cls?: string;
      readonly num?: boolean;
      readonly title?: string;
    };

interface TableHeader {
  readonly label: string;
  readonly cls?: string;
  readonly title?: string;
}

function cellProps(c: Cell): { cls: string; text: ComponentChildren; title?: string } {
  if (c !== null && typeof c === 'object' && !Array.isArray(c)) {
    const o = c as { text?: ComponentChildren; cls?: string; num?: boolean; title?: string };
    if (o.text !== undefined) {
      return {
        cls: `${o.cls ?? ''}${o.num ? ' num' : ''}`.trim(),
        text: o.text,
        ...(o.title !== undefined ? { title: o.title } : {}),
      };
    }
  }
  return { cls: '', text: c as ComponentChildren };
}

export function Table({
  headers,
  rows,
  onRow,
  className = '',
}: {
  headers: readonly (string | TableHeader)[];
  rows: readonly (readonly Cell[])[];
  onRow?: (index: number) => void;
  className?: string;
}) {
  return html`<div class="table-wrap">
    <table class="tbl ${className}">
      <thead>
        <tr>
          ${headers.map((h) => {
            const o = typeof h === 'string' ? { label: h } : h;
            return html`<th class=${o.cls} title=${o.title}>${o.label}</th>`;
          })}
        </tr>
      </thead>
      <tbody>
        ${rows.map(
          (cells, i) => html`<tr
          class=${onRow ? 'click' : undefined}
          onClick=${onRow ? () => onRow(i) : undefined}
        >
          ${cells.map((c) => {
            const p = cellProps(c);
            return html`<td class=${p.cls || undefined} title=${p.title}>${p.text}</td>`;
          })}
        </tr>`,
        )}
      </tbody>
    </table>
  </div>`;
}

export function Kv({ pairs }: { pairs: readonly (readonly [string, ComponentChildren] | null)[] }) {
  return html`<div class="kv">
    ${pairs.map((p) => {
      if (!p) return null;
      const v = p[1] === null || p[1] === undefined || p[1] === '' ? '—' : p[1];
      return html`<div class="kv-row"><span class="k">${p[0]}</span><span class="v">${v}</span></div>`;
    })}
  </div>`;
}

export function Readout({
  items,
}: {
  items: readonly (readonly [string, ComponentChildren, string?])[];
}) {
  return html`<div class="stats">
    ${items.map(
      (it) => html`<div>
        <span class="k">${it[0]}</span>
        <span class="v ${it[2] ?? ''}">${it[1]}</span>
      </div>`,
    )}
  </div>`;
}

export interface EmptyAction {
  readonly label: string;
  readonly href?: string;
  readonly onClick?: () => void;
}

export function Empty({
  title,
  hint,
  action,
}: {
  title: string;
  hint?: string;
  action?: EmptyAction;
}) {
  return html`<div class="empty">
    <div class="big">${title}</div>
    ${hint ? html`<div>${hint}</div>` : null}
    ${
      action
        ? action.href
          ? html`<a class="ghost" href=${action.href}>${action.label}</a>`
          : html`<button class="ghost" onClick=${action.onClick}>${action.label}</button>`
        : null
    }
  </div>`;
}

export function ErrorBox({ message }: { message: string }) {
  return html`<div class="panel error-box">
    <div class="error-title"><span class="icon-dot"></span>载入失败</div>
    <p>${message}</p>
    <p class="hint">检查服务端日志，或点右上角「刷新」重试。</p>
  </div>`;
}

export function Skeleton() {
  return html`<div class="skeleton-stack">
    <div class="skeleton cards-skeleton">
      <div></div><div></div><div></div><div></div>
    </div>
    <div class="skeleton block-skeleton"></div>
    <div class="skeleton block-skeleton short"></div>
  </div>`;
}

export function DiffBlock({
  before,
  after,
}: {
  before: string | null | undefined;
  after: string | null | undefined;
}) {
  const rows = lineDiff(before, after);
  let added = 0;
  let removed = 0;
  for (const r of rows) {
    if (r.t === 'add') added++;
    if (r.t === 'del') removed++;
  }
  return html`<div class="diff-wrap">
    <div class="chips">
      <${Pill} text=${`+${added}`} kind="ok" />
      <${Pill} text=${`-${removed}`} kind="bad" />
      ${added === 0 && removed === 0 ? html`<${Pill} text="无文本变化" />` : null}
    </div>
    <pre class="diff">${rows.map(
      (r) =>
        html`<span class=${r.t}>${`${r.t === 'add' ? '+ ' : r.t === 'del' ? '- ' : '  '}${r.s}\n`}</span>`,
    )}</pre>
  </div>`;
}
