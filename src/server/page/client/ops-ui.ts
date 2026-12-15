/** 操作面共用小部件：diff 渲染、校验预览块、状态 pill */
import { html } from './html.js';
import type { LineDiff } from './ops-api.js';
import { ErrorBox, Pill } from './ui.js';

const STATUS_KIND: Readonly<Record<string, 'ok' | 'bad' | 'warn' | 'accent' | ''>> = {
  queued: 'accent',
  running: 'warn',
  succeeded: 'ok',
  failed: 'bad',
  cancelled: '',
};

export function StatusPill({ status }: { status: string }) {
  return html`<${Pill} text=${status} kind=${STATUS_KIND[status] ?? ''} />`;
}

export function DiffLines({ diff }: { diff: LineDiff }) {
  if (!diff.changed) return html`<div class="hint">没有文本变化</div>`;
  return html`<div class="diff-wrap">
    <div class="chips">
      <${Pill} text=${`+${diff.added}`} kind="ok" />
      <${Pill} text=${`-${diff.removed}`} kind="bad" />
    </div>
    <pre class="diff">${diff.lines.map(
      (l) =>
        html`<span class=${l.op === '+' ? 'add' : l.op === '-' ? 'del' : 'ctx'}>${`${
          l.op === ' ' ? '  ' : `${l.op} `
        }${l.text}\n`}</span>`,
    )}</pre>
  </div>`;
}

export interface PreviewResult {
  readonly ok?: boolean;
  readonly errors?: readonly string[];
  readonly diff?: LineDiff;
}

export function PreviewBlock({ preview }: { preview: PreviewResult | null }) {
  if (preview === null) return null;
  const errors = preview.errors ?? [];
  return html`<div class="ops-preview">
    ${
      preview.ok === undefined
        ? null
        : preview.ok
          ? html`<${Pill} text="校验通过" kind="ok" />`
          : html`<${Pill} text="校验失败" kind="bad" />`
    }
    ${
      errors.length > 0
        ? html`<ul class="fail-list">${errors.map((e) => html`<li>${e}</li>`)}</ul>`
        : null
    }
    ${preview.diff ? html`<div class="mt10"><${DiffLines} diff=${preview.diff} /></div>` : null}
  </div>`;
}

export function OpsError({ error }: { error: string | null }) {
  return error === null ? null : html`<div class="mt10"><${ErrorBox} message=${error} /></div>`;
}
