/**
 * 报告详情的「逐条用例」：表格行 + 展开后的详情块。
 *
 * 详情（任务原文、模型输出、失败断言、副作用、判官、trace）收在带竖线的容器里；
 * 通过率数字本身由服务端给出，这里不做聚合。
 */
import { useState } from 'preact/hooks';
import { copyText } from './api.js';
import { tok } from './format.js';
import { html } from './html.js';
import type { RawCase, RawEffect, RawJudge, RunCase } from './types.js';
import { Empty, Panel, Pill } from './ui.js';

const HEAD: readonly { readonly label: string; readonly cls?: string }[] = [
  { label: '用例' },
  { label: '结果' },
  { label: 'token', cls: 'num' },
  { label: '轮次', cls: 'num' },
  { label: '工具', cls: 'num' },
  { label: '耗时', cls: 'num' },
  { label: '路由' },
];

function Effects({ effects }: { effects: readonly RawEffect[] }) {
  return html`<div class="taskbox">
    <div class="cap">外部状态（工具桩世界）</div>
    ${effects.map((e) => {
      const has = e.actual !== undefined;
      const agree = has && String(e.actual) === String(e.expected);
      return html`<div class="meta effect-line">
        <code class="tid">${e.path}</code>
        <span>${`  ${has ? String(e.actual) : '（没有这个键）'} → `}</span>
        <span class=${agree ? 'ok' : 'bad'}>${String(e.expected)}</span>
      </div>`;
    })}
  </div>`;
}

function JudgeMisses({ judge }: { judge: RawJudge }) {
  if (!judge.misses?.length) return null;
  return html`<div class="taskbox">
    <div class="cap">判官：不合格项</div>
    ${judge.misses.map((m) => html`<div class="meta">${m}</div>`)}
  </div>`;
}

function factsOf(c: RunCase, raw: RawCase): string[] {
  const facts: string[] = [];
  if (raw.memoryKeys?.length) facts.push(`记忆 ${raw.memoryKeys.join(', ')}`);
  if (raw.judge) {
    facts.push(
      raw.judge.error
        ? '判官未给出结论'
        : `判官 ${raw.judge.yes}/${raw.judge.total}${raw.judge.gate ? '（参与判定）' : ''}`,
    );
  }
  if (c.stopReason) facts.push(`stopReason ${c.stopReason}`);
  if (c.peakContextTokens !== undefined) facts.push(`峰值上下文 ${tok(c.peakContextTokens)}`);
  if (c.compactions !== undefined) facts.push(`压缩 ${c.compactions} 次`);
  if (c.toolCalls !== undefined) facts.push(`工具调用 ${c.toolCalls}`);
  if (c.samples !== undefined) facts.push(`采样 ${c.passedSamples ?? 0}/${c.samples}`);
  return facts;
}

function CaseDetail({ c, raw }: { c: RunCase; raw: RawCase }) {
  const facts = factsOf(c, raw);
  return html`<div class="case-detail">
    ${c.task ? html`<div class="taskbox">${c.task}</div>` : null}
    ${
      c.failures?.length
        ? html`<ul class="fail-list">
          ${c.failures.map((f) => html`<li>${f}</li>`)}
        </ul>`
        : null
    }
    ${
      c.excerpt
        ? html`<div class="taskbox">
          <div class="cap">模型输出（裁剪）</div>
          <div class="pre-wrap">${c.excerpt}</div>
        </div>`
        : null
    }
    ${raw.effects?.length ? html`<${Effects} effects=${raw.effects} />` : null}
    ${raw.judge ? html`<${JudgeMisses} judge=${raw.judge} />` : null}
    ${facts.length ? html`<div class="meta facts">${facts.join(' · ')}</div>` : null}
    ${
      c.traceId
        ? html`<div class="meta">
          <span class="lbl">trace</span>
          <code
            class="tid clickable"
            title=${`点击复制：harness trace ${c.traceId}`}
            onClick=${(e: Event) => {
              e.stopPropagation();
              copyText(`harness trace ${c.traceId}`);
            }}
          >${c.traceId}</code>
        </div>`
        : null
    }
  </div>`;
}

function CaseRow({
  c,
  raw,
  open,
  onToggle,
}: {
  c: RunCase;
  raw: RawCase;
  open: boolean;
  onToggle: () => void;
}) {
  const failures = c.failures ?? [];
  return [
    html`<tr class=${open ? 'click open' : 'click'} onClick=${onToggle}>
      <td>
        <span class="caret"></span>
        <span class="name">${c.name}</span>
        ${
          failures.length
            ? html`<span class="row-pill">
              <${Pill}
                text=${c.passed ? '采样含失败' : `${failures.length} 处断言未过`}
                kind=${c.passed ? 'warn' : 'bad'}
              />
            </span>`
            : null
        }
      </td>
      <td><${Pill} text=${c.passed ? '通过' : '失败'} kind=${c.passed ? 'ok' : 'bad'} /></td>
      <td class="num">${tok(c.tokens)}</td>
      <td class="num">${c.iterations}</td>
      <td class=${c.toolCalls === undefined ? 'num muted' : 'num'}>
        ${c.toolCalls === undefined ? '—' : c.toolCalls}
      </td>
      <td class="num">
        ${c.durationMs === undefined ? '—' : `${(c.durationMs / 1000).toFixed(1)}s`}
      </td>
      <td class="muted">${c.routedTo || '—'}</td>
    </tr>`,
    open
      ? html`<tr class="detail-row">
          <td class="detail" colSpan=${HEAD.length}>
            <${CaseDetail} c=${c} raw=${raw} />
          </td>
        </tr>`
      : null,
  ];
}

export function CasesPanel({
  cases,
  rawCases,
  defaultExpanded = [],
}: {
  cases: readonly RunCase[];
  rawCases?: readonly RawCase[];
  /** 初始就展开的用例名（测试与未来深链用；默认全部收起） */
  defaultExpanded?: readonly string[];
}) {
  const [onlyBad, setOnlyBad] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(defaultExpanded));
  const rawByName: Record<string, RawCase> = {};
  for (const c of rawCases ?? []) {
    if (c?.name) rawByName[c.name] = c;
  }
  const visible = onlyBad ? cases.filter((c) => !c.passed) : cases;
  const toggle = (name: string): void => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  return html`<${Panel}
    title="逐条用例"
    hint=${`${cases.length} 条`}
    flush=${true}
  >
    <div class="case-bar">
      <button
        class="chip"
        aria-pressed=${onlyBad ? 'true' : 'false'}
        onClick=${() => setOnlyBad((v) => !v)}
      >${onlyBad ? '显示全部' : '只看失败'}</button>
      <div class="grow"></div>
      <span class="hint">点一行展开任务原文与失败断言</span>
    </div>
    ${
      visible.length === 0
        ? html`<${Empty}
          title=${onlyBad ? '没有失败的用例' : '这一轮没有用例记录'}
          hint=${onlyBad ? '全部通过 —— 关掉筛选看完整列表。' : undefined}
        />`
        : html`<div class="table-wrap">
          <table class="tbl cases">
            <thead>
              <tr>
                ${HEAD.map((h) => html`<th class=${h.cls ?? ''}>${h.label}</th>`)}
              </tr>
            </thead>
            <tbody>
              ${visible.map((c) =>
                CaseRow({
                  c,
                  raw: rawByName[c.name] ?? { name: c.name },
                  open: expanded.has(c.name),
                  onToggle: () => toggle(c.name),
                }),
              )}
            </tbody>
          </table>
        </div>`
    }
  </${Panel}>`;
}
