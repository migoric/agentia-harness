/** 操作台 · 人工标注：判官校准样本（evals/judge-gold.json）的增删改与保存 */
import { useState } from 'preact/hooks';
import { api, toast } from '../api.js';
import { Loadable } from '../common.js';
import { useResource } from '../context.js';
import { when } from '../format.js';
import { html } from '../html.js';
import { writeJson } from '../ops-api.js';
import { OpsError } from '../ops-ui.js';
import { Card, Cards, Empty, Panel, Pill } from '../ui.js';

interface GoldEntry {
  readonly rubric: string;
  readonly task: string;
  readonly output: string;
  readonly passes: boolean;
}

interface GoldRubric {
  readonly path: string;
  readonly title?: string;
  readonly checks: readonly string[];
}

interface GoldView {
  readonly file: string;
  readonly exists: boolean;
  readonly fingerprint: string | null;
  readonly entries: readonly GoldEntry[];
  readonly rubrics: readonly GoldRubric[];
  readonly calibration: {
    readonly entries: number;
    readonly minEntries: number;
    readonly minAgreement: number;
    readonly enoughEntries: boolean;
    readonly latest: {
      readonly model: string;
      readonly entries: number;
      readonly agreement: number;
      readonly report: string;
      readonly at?: string;
    } | null;
  };
}

export function OpsLabelView() {
  const res = useResource(() => api<GoldView>('/api/judge-gold'), []);
  return html`<${Loadable}
    res=${res}
    render=${(v: GoldView) => html`<${LabelInner} key=${v.fingerprint ?? 'new'} view=${v} />`}
  />`;
}

function LabelInner({ view }: { view: GoldView }) {
  const [fingerprint, setFingerprint] = useState(view.fingerprint);
  const [entries, setEntries] = useState<readonly GoldEntry[]>(view.entries);
  const [cal, setCal] = useState(view.calibration);
  const [rubric, setRubric] = useState(view.rubrics[0]?.path ?? '');
  const [task, setTask] = useState('');
  const [output, setOutput] = useState('');
  const [passes, setPasses] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (next: readonly GoldEntry[]): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const r = await writeJson<{ changed: number; view: GoldView }>('PUT', '/api/judge-gold', {
        fingerprint,
        entries: next,
      });
      setEntries(r.view.entries);
      setFingerprint(r.view.fingerprint);
      setCal(r.view.calibration);
      setDirty(false);
      toast(`已保存 ${r.changed} 条样本`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const add = (): void => {
    if (rubric === '' || task.trim() === '' || output.trim() === '') {
      toast('需要 rubric / task / output');
      return;
    }
    setEntries([...entries, { rubric, task: task.trim(), output, passes }]);
    setTask('');
    setOutput('');
    setDirty(true);
  };

  const latest = cal.latest;
  return html`<div class="stack">
    <${Cards}>
      <${Card}
        label="样本数"
        value=${String(entries.length)}
        hint=${`门槛 ≥ ${cal.minEntries} 条`}
        tone=${cal.enoughEntries ? 'ok' : 'warn'}
      />
      <${Card}
        label="条数门槛"
        value=${cal.enoughEntries ? '达标' : '未达标'}
        hint=${`还差 ${Math.max(0, cal.minEntries - entries.length)} 条`}
        tone=${cal.enoughEntries ? 'ok' : 'warn'}
      />
      <${Card}
        label="最近一致率"
        value=${latest === null ? '暂无' : `${(latest.agreement * 100).toFixed(1)}%`}
        hint=${
          latest === null
            ? `要求 ≥ ${(cal.minAgreement * 100).toFixed(0)}%，跑一次带判官的评测才有读数`
            : `${latest.model} · ${latest.entries} 条 · ${latest.report}`
        }
        tone=${latest === null ? '' : latest.agreement >= cal.minAgreement ? 'ok' : 'bad'}
      />
      <${Card}
        label="最近一致率时间"
        value=${latest?.at ? when(latest.at) : '—'}
        hint="来自最近的评测报告"
      />
    </${Cards}>

    <${Panel} title="评定样本" hint=${`${view.file} · 逐条标 yes/no`}>
      ${
        entries.length === 0
          ? html`<${Empty}
            title="还没有标注样本"
            hint="从下面的表单添加第一条：选评分清单，贴任务与输出，标它是否通过。"
          />`
          : html`<div class="table-wrap"><table class="tbl">
            <thead><tr><th>rubric</th><th>任务</th><th>输出</th><th>标定</th><th></th></tr></thead>
            <tbody>
              ${entries.map(
                (e, i) => html`<tr>
                  <td class="name">${e.rubric}</td>
                  <td><div class="ops-cell">${e.task}</div></td>
                  <td><div class="ops-cell">${e.output}</div></td>
                  <td>
                    <button
                      class="chip ${e.passes ? 'active-filter' : ''}"
                      onClick=${() => {
                        setEntries(
                          entries.map((x, j) => (j === i ? { ...x, passes: !x.passes } : x)),
                        );
                        setDirty(true);
                      }}
                    >
                      <${Pill} text=${e.passes ? 'yes' : 'no'} kind=${e.passes ? 'ok' : 'bad'} />
                    </button>
                  </td>
                  <td>
                    <button
                      class="ghost"
                      onClick=${() => {
                        setEntries(entries.filter((_, j) => j !== i));
                        setDirty(true);
                      }}
                    >删除</button>
                  </td>
                </tr>`,
              )}
            </tbody>
          </table></div>`
      }
      ${
        dirty || error !== null
          ? html`<div class="ops-actions">
            ${dirty ? html`<span class="hint">有未保存改动</span>` : null}
            <button class="ghost primary" disabled=${busy} onClick=${() => void save(entries)}>
              ${busy ? '保存中…' : '保存标注'}
            </button>
            ${
              dirty
                ? html`<button class="ghost" onClick=${() => {
                    setEntries(view.entries);
                    setDirty(false);
                  }}>
                  放弃改动
                </button>`
                : null
            }
          </div>`
          : null
      }
      <${OpsError} error=${error} />
      ${
        view.rubrics.length === 0
          ? html`<div class="hint mt10">evals/ 下没有可用的评分清单（# 标题 + - 问句）。</div>`
          : null
      }
    </${Panel}>

    <${Panel} title="添加一条样本" hint="rubric 只能选 evals/ 下真实可读的评分清单">
      <div class="ops-form">
        <label>
          <span>评分清单</span>
          <select class="select" value=${rubric} onChange=${(e: Event) => setRubric((e.target as HTMLSelectElement).value)}>
            ${view.rubrics.map(
              (r) =>
                html`<option value=${r.path}>${r.path}${r.title ? ` · ${r.title}` : ''}</option>`,
            )}
          </select>
        </label>
        <label>
          <span>标定（passes）</span>
          <select
            class="select"
            value=${passes ? 'yes' : 'no'}
            onChange=${(e: Event) => setPasses((e.target as HTMLSelectElement).value === 'yes')}
          >
            <option value="yes">yes · 应通过</option>
            <option value="no">no · 不应通过</option>
          </select>
        </label>
        <label class="wide">
          <span>任务原文</span>
          <textarea rows=${2} value=${task} onInput=${(e: Event) => setTask((e.target as HTMLTextAreaElement).value)} />
        </label>
        <label class="wide">
          <span>输出文本</span>
          <textarea rows=${3} value=${output} onInput=${(e: Event) => setOutput((e.target as HTMLTextAreaElement).value)} />
        </label>
        <button class="ghost primary" onClick=${add}>加入列表</button>
        <button class="ghost" onClick=${() => void save([...entries, { rubric, task: task.trim(), output, passes }])}>
          加入并保存
        </button>
      </div>
    </${Panel}>
  </div>`;
}
