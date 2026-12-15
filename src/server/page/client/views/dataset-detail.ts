/** 数据集详情页：源资产（查看 / 编辑保存）/ 行表 / 引用模板 / 发起采集 / 历史采集 */
import { useEffect, useState } from 'preact/hooks';
import { api, toast } from '../api.js';
import { DetailHead, Loadable } from '../common.js';
import { useResource } from '../context.js';
import { when } from '../format.js';
import { html } from '../html.js';
import { fetchSession, writeJson } from '../ops-api.js';
import { OpsError } from '../ops-ui.js';
import { Card, Cards, Kv, Panel, Pill, Table } from '../ui.js';
import {
  type DatasetDetailData,
  type DatasetDetailResponse,
  DatasetRunsTable,
  InvalidList,
} from './dataset-parts.js';

interface SaveResult {
  readonly fingerprint: string;
}

function DatasetEditor({
  name,
  dataset,
  sourceFp,
  rowsText,
  canOperate,
  onSaved,
}: {
  name: string;
  dataset: DatasetDetailData;
  sourceFp: string;
  rowsText: string;
  canOperate: boolean;
  onSaved: () => void;
}) {
  const [description, setDescription] = useState(dataset.description ?? '');
  const [task, setTask] = useState(dataset.task);
  const [notes, setNotes] = useState(dataset.notes ?? '');
  const [rows, setRows] = useState(rowsText);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);

  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const body: Record<string, unknown> = { task, rows, fingerprint: sourceFp };
      body.description = description.trim() === '' ? null : description;
      body.notes = notes.trim() === '' ? null : notes;
      await writeJson<SaveResult>('PUT', `/api/datasets/${encodeURIComponent(name)}`, body);
      setSavedAt(new Date().toISOString());
      toast('已保存数据集源');
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return html`<${Panel}
    title="源资产"
    hint="改的是 evals/datasets/<name>/（DATASET.md + rows.csv）；保存带文件指纹乐观锁，别人先改过会被 409 拦下"
    badges=${savedAt !== null ? [{ text: '已保存', kind: 'ok' }] : undefined}
  >
    <div class="ops-form">
      <label>
        <span>描述</span>
        <input
          type="text"
          value=${description}
          onInput=${(e: Event) => setDescription((e.target as HTMLInputElement).value)}
        />
      </label>
      <label class="wide">
        <span>task 模板（{{列名}} 按行替换；每行采集发出去的任务）</span>
        <textarea
          class="mono-area"
          rows="2"
          value=${task}
          onInput=${(e: Event) => setTask((e.target as HTMLTextAreaElement).value)}
        ></textarea>
      </label>
      <label class="wide">
        <span>rows.csv（第一列是行主键；保存前校验主键唯一与占位符列存在）</span>
        <textarea
          class="mono-area"
          rows="7"
          value=${rows}
          onInput=${(e: Event) => setRows((e.target as HTMLTextAreaElement).value)}
        ></textarea>
      </label>
      <label class="wide">
        <span>备注（写进 DATASET.md 正文）</span>
        <textarea
          rows="2"
          value=${notes}
          onInput=${(e: Event) => setNotes((e.target as HTMLTextAreaElement).value)}
        ></textarea>
      </label>
      <button class="ghost primary" disabled=${busy || !canOperate} onClick=${() => void save()}>
        ${busy ? '保存中…' : '保存源资产'}
      </button>
      <span class="hint">源指纹 ${sourceFp.slice(0, 12)}</span>
    </div>
    ${
      !canOperate
        ? html`<div class="hint mt8">需要先登录：<a href="#/ops">到操作台登录</a>（会话 cookie + CSRF 后才能保存）</div>`
        : null
    }
    <${OpsError} error=${error} />
  </${Panel}>`;
}

function RowsPanel({ dataset }: { dataset: DatasetDetailData }) {
  const cols = dataset.columns.slice(1);
  if (dataset.rows.length === 0) {
    return html`<div class="hint">没有数据行</div>`;
  }
  return html`<${Table}
    headers=${['主键', ...cols]}
    rows=${dataset.rows.map((r) => [r.key, ...cols.map((c) => r.cells[c] ?? '')])}
  />`;
}

function StartRunPanel({
  name,
  canOperate,
  onStarted,
}: {
  name: string;
  canOperate: boolean;
  onStarted: () => void;
}) {
  const [only, setOnly] = useState('');
  const [concurrency, setConcurrency] = useState('');
  const [timeout, setTimeoutText] = useState('');
  const [retries, setRetries] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async (): Promise<void> => {
    const params: Record<string, unknown> = {};
    const keys = only
      .split(',')
      .map((x) => x.trim())
      .filter((x) => x !== '');
    if (keys.length > 0) params.only = keys;
    if (concurrency.trim() !== '') params.concurrency = Number(concurrency);
    if (timeout.trim() !== '') params.timeoutMs = Number(timeout);
    if (retries.trim() !== '') params.retries = Number(retries);
    setBusy(true);
    setError(null);
    try {
      const r = await writeJson<{ job: { id: string } }>(
        'POST',
        `/api/datasets/${encodeURIComponent(name)}/runs`,
        params,
      );
      toast(`已提交采集任务 ${r.job.id}`);
      onStarted();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return html`<${Panel}
    title="发起采集"
    hint="按数据集的行逐条执行 agent 收集输出（不做断言）；走操作台任务队列，可取消；落到 .workspace/datasets/<name>/runs/"
  >
    <div class="ops-form">
      <label>
        <span>只采集这些行（主键，逗号分隔；留空 = 全部）</span>
        <input
          type="text"
          placeholder="例如 r1,r2"
          value=${only}
          onInput=${(e: Event) => setOnly((e.target as HTMLInputElement).value)}
        />
      </label>
      <label>
        <span>并发（留空 = 1）</span>
        <input
          type="text"
          placeholder="1"
          value=${concurrency}
          onInput=${(e: Event) => setConcurrency((e.target as HTMLInputElement).value)}
        />
      </label>
      <label>
        <span>单行超时 ms（留空 = 不限）</span>
        <input
          type="text"
          value=${timeout}
          onInput=${(e: Event) => setTimeoutText((e.target as HTMLInputElement).value)}
        />
      </label>
      <label>
        <span>失败重试（只对抛错/收尾异常）</span>
        <input
          type="text"
          placeholder="0"
          value=${retries}
          onInput=${(e: Event) => setRetries((e.target as HTMLInputElement).value)}
        />
      </label>
      <button class="ghost primary" disabled=${busy || !canOperate} onClick=${() => void start()}>
        ${busy ? '提交中…' : '开始采集'}
      </button>
    </div>
    ${
      !canOperate
        ? html`<div class="hint mt8">需要先登录：<a href="#/ops">到操作台登录</a>（会话 cookie + CSRF 后才能发起）</div>`
        : null
    }
    <${OpsError} error=${error} />
  </${Panel}>`;
}

export function DatasetDetailView({ name }: { name: string }) {
  const [nonce, setNonce] = useState(0);
  const res = useResource(
    () => api<DatasetDetailResponse>(`/api/datasets/${encodeURIComponent(name)}`),
    [name, nonce],
  );
  const sess = useResource(() => fetchSession().catch(() => null), [nonce]);
  const bump = (): void => setNonce((n) => n + 1);
  const running = res.data?.runs.some((r) => r.status === 'running') === true;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNonce((n) => n + 1), 2000);
    return () => clearInterval(t);
  }, [running]);
  const session = sess.data ?? null;
  const canOperate =
    session === null || session.authenticated === true || session.authEnabled === false;
  return html`<${Loadable}
    res=${res}
    render=${(d: DatasetDetailResponse) => {
      const ds = d.dataset;
      return html`<div class="stack">
        <${DetailHead}
          title=${`数据集 ${ds.name}`}
          meta=${`${ds.rowCount} 行 · ${ds.columns.length} 列 · 指纹 ${ds.fingerprint.slice(0, 12)}${
            ds.description !== undefined ? ` · ${ds.description}` : ''
          }`}
          backHref="#/datasets"
          backLabel="返回数据集"
          actions=${html`<div class="chips">
            <${Pill}
              text=${d.cases.length > 0 ? `${d.cases.length} 个用例模板引用` : '暂无模板引用'}
              kind=${d.cases.length > 0 ? 'accent' : ''}
            />
            <a class="chip" href="#/datasets">全部数据集</a>
          </div>`}
        />
        <${Cards}>
          <${Card} label="样本行" value=${String(ds.rowCount)} hint=${`列：${ds.columns.join(', ')}`} />
          <${Card} label="引用模板" value=${String(d.cases.length)} hint="模板写 dataset: 即按行展开" />
          <${Card}
            label="采集记录"
            value=${String(d.runs.length)}
            hint=${d.runs[0] !== undefined ? `最近 ${when(d.runs[0].createdAt)} · ${d.runs[0].status}` : '还没有采集'}
            tone=${running ? 'warn' : ''}
          />
          <${Card} label="资产指纹" value=${ds.fingerprint.slice(0, 12)} hint="数据行变化进入用例集指纹" />
        </${Cards}>
        <${Panel} title="任务模板与元数据">
          <${Kv}
            pairs=${[
              ['task 模板', ds.task],
              ['描述', ds.description ?? null],
              ['备注', ds.notes ?? null],
              ['列', ds.columns.join(', ')],
              ['占位符', 'task 里的 {{列}} 在采集与展开用例时按行替换'],
              [
                '源文件',
                `${ds.path.split('/evals/')[1] ?? ds.path} · ${ds.rowsPath.split('/evals/')[1] ?? ds.rowsPath}`,
              ],
            ]}
          />
        </${Panel}>
        <${Panel} title="样本行" hint="第一列是行主键；用例按「模板 × 行」展开后名字带主键" flush>
          <${RowsPanel} dataset=${ds} />
        </${Panel}>
        <${Panel}
          title="引用它的用例模板"
          hint="用例写 dataset: <name>，加载时按数据集的行展开（与 variants 占位符同一套语义）"
        >
          ${
            d.cases.length === 0
              ? html`<div class="hint">还没有模板引用它：在 evals/ 下写一条用例，frontmatter 加 dataset: ${ds.name}</div>`
              : html`<div class="chips">
                ${d.cases.map((c) => html`<a class="chip mono-chip" href="#/ops/cases">${c}</a>`)}
              </div>`
          }
        </${Panel}>
        <${StartRunPanel} name=${name} canOperate=${canOperate} onStarted=${bump} />
        <${Panel}
          title="采集记录"
          hint="每次采集一行一份输出；点进去逐行看输出、标 pass/fail、把失败行回流成用例"
          flush
        >
          <${DatasetRunsTable} runs=${d.runs} />
          <${InvalidList} title="无效采集记录" items=${d.invalidRuns} />
        </${Panel}>
        <${DatasetEditor}
          key=${d.source.fingerprint}
          name=${name}
          dataset=${ds}
          sourceFp=${d.source.fingerprint}
          rowsText=${d.source.rowsText}
          canOperate=${canOperate}
          onSaved=${bump}
        />
      </div>`;
    }}
  />`;
}
