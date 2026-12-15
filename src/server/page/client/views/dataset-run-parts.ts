/** 单次采集运行详情的行卡片与标注小件（视图主体在 dataset-run.ts；行数守卫要求拆开） */
import { money, tok, when } from '../format.js';
import { type ComponentChildren, html } from '../html.js';
import { Panel, Pill } from '../ui.js';
import {
  type DatasetRowResult,
  type DatasetRun,
  durText,
  type LabelVerdict,
  ROW_STATUS_KIND,
  ROW_STATUS_LABEL,
  type RowLabel,
  STOP_LABEL,
  VERDICT_KIND,
  VERDICT_LABEL,
} from './dataset-parts.js';

export interface CreatedCase {
  readonly name: string;
  readonly file: string;
  readonly key: string;
}

export interface EditState {
  readonly verdict: LabelVerdict;
  readonly note: string;
}

export function verdictOf(
  edits: Readonly<Record<string, EditState>>,
  labels: Readonly<Record<string, RowLabel>>,
  key: string,
): LabelVerdict {
  return edits[key]?.verdict ?? labels[key]?.verdict ?? 'unlabeled';
}

export function noteOf(
  edits: Readonly<Record<string, EditState>>,
  labels: Readonly<Record<string, RowLabel>>,
  key: string,
): string {
  return edits[key]?.note ?? labels[key]?.note ?? '';
}

function RowHead({ row }: { row: DatasetRowResult }) {
  return html`<div class="chips">
    <b class="run-name">行 ${row.key}</b>
    <${Pill}
      text=${ROW_STATUS_LABEL[row.status] ?? row.status}
      kind=${ROW_STATUS_KIND[row.status] ?? ''}
    />
    <span class="hint">
      收尾 ${STOP_LABEL[row.stopReason] ?? row.stopReason} · ${durText(row.durationMs)} · ${row.iterations} 步 · ${tok(row.tokens)} tokens${
        row.costUsd !== undefined ? ` · ${money(row.costUsd)}` : ''
      }${row.traceId !== undefined ? ` · trace ${row.traceId.slice(0, 12)}` : ''}
    </span>
  </div>`;
}

export function RowCard({
  row,
  verdict,
  note,
  dirty,
  canOperate,
  busy,
  onEdit,
  onHarvest,
}: {
  row: DatasetRowResult;
  verdict: LabelVerdict;
  note: string;
  dirty: boolean;
  canOperate: boolean;
  busy: boolean;
  onEdit: (verdict: LabelVerdict, note: string) => void;
  onHarvest: () => void;
}) {
  const disabled = !canOperate || busy;
  return html`<div class="ops-approval">
    <${RowHead} row=${row} />
    <div class="taskbox">
      <div class="cap">任务</div>
      <div class="pre-wrap">${row.task}</div>
    </div>
    <div class="block">
      <b>采集输出${row.error !== undefined ? ' · 失败原因' : ''}</b>
      ${row.error !== undefined ? html`<div class="ops-cell bad">${row.error}</div>` : null}
      <div class="pre-wrap mono-area">${row.output.trim() === '' ? '（无输出）' : row.output}</div>
    </div>
    <div class="ops-form mt10">
      <label class="wide">
        <span>
          人工标注：<${Pill}
            text=${VERDICT_LABEL[verdict] ?? verdict}
            kind=${VERDICT_KIND[verdict] ?? ''}
          />${dirty ? html` <span class="hint">（未保存）</span>` : null}
        </span>
        <div class="chips">
          ${(['pass', 'fail', 'unlabeled'] as const).map(
            (v) => html`<button
              class="chip"
              aria-pressed=${verdict === v ? 'true' : 'false'}
              disabled=${disabled}
              onClick=${() => onEdit(v, note)}
            >
              ${VERDICT_LABEL[v]}
            </button>`,
          )}
          <button class="ghost" disabled=${disabled} onClick=${onHarvest}>回流成用例</button>
        </div>
      </label>
      <label class="wide">
        <span>备注（例如为什么判 fail；清空保存即清除备注）</span>
        <input
          type="text"
          placeholder="答非所问 / 漏了退款金额…"
          value=${note}
          disabled=${disabled}
          onInput=${(e: Event) => onEdit(verdict, (e.target as HTMLInputElement).value)}
        />
      </label>
    </div>
  </div>`;
}

export function HarvestedPanel({ created }: { created: readonly CreatedCase[] }) {
  if (created.length === 0) return null;
  return html`<${Panel}
    title="已回流成用例"
    hint="写在 evals/<名字>.md（expect_ok: true + 注释；断言只有 expect_ok，请补结果类断言）；列表不会覆盖已有用例"
  >
    <div class="chips">
      ${created.map(
        (c) =>
          html`<span class="tid">${c.name}</span><span class="hint">来自行 ${c.key} · ${c.file}</span>`,
      )}
    </div>
  </${Panel}>`;
}

function ActionsBar({
  canOperate,
  dirtyCount,
  failCount,
  saving,
  harvesting,
  onSave,
  onHarvestFail,
}: {
  canOperate: boolean;
  dirtyCount: number;
  failCount: number;
  saving: boolean;
  harvesting: boolean;
  onSave: () => void;
  onHarvestFail: () => void;
}): ComponentChildren {
  if (!canOperate) {
    return html`<div class="hint">
      需要先登录：<a href="#/ops">到操作台登录</a>（会话 cookie + CSRF 后才能保存标注 / 回流）
    </div>`;
  }
  return html`<div class="chips">
    <button class="ghost primary" disabled=${saving || dirtyCount === 0} onClick=${onSave}>
      ${saving ? '保存中…' : `保存标注（${dirtyCount} 行改动）`}
    </button>
    <button class="ghost" disabled=${harvesting || failCount === 0} onClick=${onHarvestFail}>
      ${harvesting ? '回流中…' : `回流已标 fail 的行（${failCount}）`}
    </button>
    <span class="hint">保存用整份替换 + 指纹乐观锁；回流只生成新用例，不覆盖已有文件</span>
  </div>`;
}

export function RowsPanel({
  name,
  run,
  labels,
  edits,
  canOperate,
  saving,
  harvestingKey,
  failCount,
  onEdit,
  onSave,
  onHarvest,
}: {
  name: string;
  run: DatasetRun;
  labels: Readonly<Record<string, RowLabel>>;
  edits: Readonly<Record<string, EditState>>;
  canOperate: boolean;
  saving: boolean;
  harvestingKey: string | null;
  failCount: number;
  onEdit: (key: string, verdict: LabelVerdict, note: string) => void;
  onSave: () => void;
  onHarvest: (keys?: readonly string[]) => void;
}) {
  const pending = run.rowKeys.filter((k) => !run.rows.some((r) => r.key === k));
  return html`<${Panel}
    title="逐行结果与标注"
    hint="采集跑成 ≠ 答对：这里由人判定 pass / fail 并写备注；失败行可单独或批量回流成用例"
    badges=${[{ text: `${run.rows.length} 行有结果`, kind: '' }]}
    actions=${html`<a class="chip" href=${`#/datasets/${encodeURIComponent(name)}`}>数据集 →</a>`}
  >
    <${ActionsBar}
      canOperate=${canOperate}
      dirtyCount=${Object.keys(edits).length}
      failCount=${failCount}
      saving=${saving}
      harvesting=${harvestingKey !== null}
      onSave=${onSave}
      onHarvestFail=${() => onHarvest()}
    />
    ${
      run.rows.length === 0
        ? html`<div class="hint mt10">
            ${run.status === 'running' ? '还没有行跑完：跑完第一行就会出现在这里（页面 2 秒轮询）' : '这次采集没有任何行结果'}
          </div>`
        : html`<div class="stack mt10">
            ${run.rows.map((row) => {
              const label = labels[row.key];
              return html`<${RowCard}
                key=${row.key}
                row=${row}
                verdict=${verdictOf(edits, labels, row.key)}
                note=${noteOf(edits, labels, row.key)}
                dirty=${edits[row.key] !== undefined}
                canOperate=${canOperate}
                busy=${saving || harvestingKey === row.key}
                onEdit=${(v: LabelVerdict, note: string) => onEdit(row.key, v, note)}
                onHarvest=${() => onHarvest([row.key])}
              />${
                label !== undefined && edits[row.key] === undefined
                  ? html`<div class="hint">上次标注：${VERDICT_LABEL[label.verdict] ?? label.verdict} · ${label.by} · ${when(label.at)}</div>`
                  : null
              }`;
            })}
          </div>`
    }
    ${
      pending.length > 0
        ? html`<div class="hint mt10">还有 ${pending.length} 行未出结果：${pending.join(', ')}</div>`
        : null
    }
  </${Panel}>`;
}

export function countFails(
  run: DatasetRun,
  labels: Readonly<Record<string, RowLabel>>,
  edits: Readonly<Record<string, EditState>>,
): number {
  return run.rows.filter((r) => verdictOf(edits, labels, r.key) === 'fail').length;
}
