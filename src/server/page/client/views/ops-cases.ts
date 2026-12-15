/** 操作台 · 用例：列表 / 正文编辑（校验预览 + 指纹乐观锁）/ 新建 / 回流 / 草稿提升 */
import { useState } from 'preact/hooks';
import { api, toast } from '../api.js';
import { Loadable } from '../common.js';
import { useResource } from '../context.js';
import { html } from '../html.js';
import { type LineDiff, writeJson } from '../ops-api.js';
import { OpsError, PreviewBlock, type PreviewResult } from '../ops-ui.js';
import { Empty, Panel, Pill } from '../ui.js';

interface CaseListItem {
  readonly name: string;
  readonly file: string;
  readonly split: string;
  readonly phase: number | null;
  readonly tags: readonly string[];
}

interface DraftItem {
  readonly case: string;
  readonly status: string;
  readonly note: string;
  readonly assertions: readonly string[];
}

interface CaseDetail {
  readonly name: string;
  readonly file: string;
  readonly fingerprint: string;
  readonly text: string;
  readonly split: string;
  readonly phase: number | null;
}

interface SaveResult {
  readonly name: string;
  readonly names: readonly string[];
  readonly file: string;
  readonly fingerprint: string;
  readonly created: boolean;
}

const NEW_TEMPLATE = '---\nname: my-case\nsplit: train\nexpect_ok: true\n---\n\n任务原文\n';

export function OpsCasesView() {
  const [nonce, setNonce] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newText, setNewText] = useState(NEW_TEMPLATE);
  const [traceId, setTraceId] = useState('');
  const [task, setTask] = useState('');
  const [harvestName, setHarvestName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const res = useResource(
    () => api<{ cases: readonly CaseListItem[]; drafts: readonly DraftItem[] }>('/api/cases'),
    [nonce],
  );
  const reload = (): void => setNonce((n) => n + 1);

  const create = async (): Promise<void> => {
    setError(null);
    try {
      const r = await writeJson<SaveResult>('POST', '/api/cases', { name: newName, text: newText });
      toast(`已新建 ${r.name}`);
      setCreating(false);
      setNewName('');
      setSelected(r.name);
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const harvest = async (): Promise<void> => {
    setError(null);
    try {
      const r = await writeJson<{ name: string }>('POST', '/api/cases/harvest', {
        traceId,
        task,
        ...(harvestName.trim() !== '' ? { name: harvestName.trim() } : {}),
      });
      toast(`已回流用例 ${r.name}`);
      setTraceId('');
      setTask('');
      setHarvestName('');
      setSelected(r.name);
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const promote = async (name: string): Promise<void> => {
    setError(null);
    try {
      const r = await writeJson<{ to: string }>('POST', '/api/cases/promote', { name });
      toast(`已提升到 ${r.to}`);
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return html`<div class="stack">
    <${Panel}
      title="用例列表"
      hint="用例是 evals/ 下的 Markdown；写操作校验后原子落盘，并持工作区锁"
      actions=${html`<button class="ghost primary" onClick=${() => setCreating((v) => !v)}>
        ${creating ? '取消新建' : '新建用例'}
      </button>`}
    >
      <${OpsError} error=${error} />
      ${
        creating
          ? html`<div class="ops-form mt10">
            <label>
              <span>新用例名（字母/数字/_/-）</span>
              <input type="text" value=${newName} onInput=${(e: Event) => setNewName((e.target as HTMLInputElement).value)} />
            </label>
            <label class="wide">
              <span>内容</span>
              <textarea rows=${8} class="mono-area" value=${newText} onInput=${(e: Event) => setNewText((e.target as HTMLTextAreaElement).value)} />
            </label>
            <button class="ghost primary" onClick=${() => void create()}>创建</button>
          </div>`
          : null
      }
      <${Loadable}
        res=${res}
        render=${(d: { cases: readonly CaseListItem[]; drafts: readonly DraftItem[] }) =>
          html`<div class="mt10">
            ${
              d.cases.length === 0
                ? html`<${Empty} title="还没有用例" hint="点右上角「新建用例」或从失败 trace 回流。" />`
                : html`<div class="table-wrap"><table class="tbl">
                  <thead><tr><th>name</th><th>文件</th><th>split</th><th>phase</th><th>tags</th></tr></thead>
                  <tbody>
                    ${d.cases.map(
                      (c) => html`<tr
                        class="click ${selected === c.name ? 'sel' : ''}"
                        onClick=${() => setSelected(c.name)}
                      >
                        <td class="name">${c.name}</td>
                        <td class="mono">${c.file}</td>
                        <td>${c.split}</td>
                        <td>${c.phase === null ? '—' : String(c.phase)}</td>
                        <td>${c.tags.join(' ') || '—'}</td>
                      </tr>`,
                    )}
                  </tbody>
                </table></div>`
            }
            ${
              d.drafts.length > 0
                ? html`<div class="mt10">
                  <div class="hint">草稿（verified 的可提升进留出集）</div>
                  <div class="table-wrap"><table class="tbl">
                    <thead><tr><th>case</th><th>状态</th><th>说明</th><th></th></tr></thead>
                    <tbody>
                      ${d.drafts.map(
                        (x) => html`<tr>
                          <td class="name">${x.case}</td>
                          <td><${Pill} text=${x.status} kind=${x.status === 'verified' ? 'ok' : 'warn'} /></td>
                          <td><div class="ops-cell">${x.note}</div></td>
                          <td>
                            <button class="ghost" onClick=${() => void promote(x.case)}>提升</button>
                          </td>
                        </tr>`,
                      )}
                    </tbody>
                  </table></div>
                </div>`
                : null
            }
          </div>`}
      />
    </${Panel}>

    ${
      selected !== null
        ? html`<${CaseEditor} key=${`${selected}:${nonce}`} name=${selected} onSaved=${reload} />`
        : null
    }

    <${Panel} title="从失败 trace 回流用例" hint="trace 里没有任务原文：必须给 task（或 fromReport，后续版本）">
      <div class="ops-form">
        <label>
          <span>traceId（可用前缀，唯一匹配）</span>
          <input type="text" value=${traceId} onInput=${(e: Event) => setTraceId((e.target as HTMLInputElement).value)} />
        </label>
        <label>
          <span>用例名（可选，缺省用 trace 前 12 位拼成 harvest-…）</span>
          <input type="text" value=${harvestName} onInput=${(e: Event) => setHarvestName((e.target as HTMLInputElement).value)} />
        </label>
        <label class="wide">
          <span>任务原文</span>
          <input type="text" value=${task} onInput=${(e: Event) => setTask((e.target as HTMLInputElement).value)} />
        </label>
        <button class="ghost primary" disabled=${traceId.trim() === '' || task.trim() === ''} onClick=${() => void harvest()}>
          回流为用例
        </button>
      </div>
    </${Panel}>
  </div>`;
}

function CaseEditor({ name, onSaved }: { name: string; onSaved: () => void }) {
  const res = useResource(() => api<CaseDetail>(`/api/cases/${encodeURIComponent(name)}`), [name]);
  return html`<${Loadable}
    res=${res}
    render=${(d: CaseDetail) => html`<${CaseEditorInner} key=${d.fingerprint} detail=${d} onSaved=${onSaved} />`}
  />`;
}

function CaseEditorInner({ detail, onSaved }: { detail: CaseDetail; onSaved: () => void }) {
  const [text, setText] = useState(detail.text);
  const [fp, setFp] = useState(detail.fingerprint);
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const doPreview = async (): Promise<void> => {
    setError(null);
    try {
      const r = await writeJson<{ ok: boolean; errors: string[]; diff: LineDiff }>(
        'POST',
        '/api/cases/preview',
        { name: detail.name, text },
      );
      setPreview(r);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const r = await writeJson<SaveResult>(
        'PUT',
        `/api/cases/${encodeURIComponent(detail.name)}`,
        {
          text,
          fingerprint: fp,
        },
      );
      setFp(r.fingerprint);
      toast(`已保存 ${r.file}`);
      setPreview(null);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return html`<${Panel}
    title=${`编辑用例 · ${detail.name}`}
    hint=${`${detail.file} · 指纹 ${fp.slice(0, 12)} · split=${detail.split}`}
    actions=${html`<div class="chips">
      <button class="ghost" onClick=${() => void doPreview()}>校验预览</button>
      <button class="ghost primary" disabled=${busy} onClick=${() => void save()}>
        ${busy ? '保存中…' : '保存'}
      </button>
    </div>`}
  >
    <textarea
      class="ops-editor mono-area"
      rows=${18}
      value=${text}
      onInput=${(e: Event) => setText((e.target as HTMLTextAreaElement).value)}
    />
    <div class="hint mt8">保存需要当前指纹一致（别人同时改过会给 409，重新打开再改）。</div>
    <${OpsError} error=${error} />
    <${PreviewBlock} preview=${preview} />
  </${Panel}>`;
}
