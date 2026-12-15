/** 数据集列表页：现有源数据集（行式样本资产）+ 新建表单 + 跨数据集最近采集 */
import { useEffect, useState } from 'preact/hooks';
import { api, toast } from '../api.js';
import { Loadable } from '../common.js';
import { useResource } from '../context.js';
import { html } from '../html.js';
import { fetchSession, writeJson } from '../ops-api.js';
import { OpsError } from '../ops-ui.js';
import { navigate } from '../router.js';
import { Card, Cards, Empty, Panel } from '../ui.js';
import {
  type DatasetListResponse,
  DatasetRunsTable,
  type DatasetSummary,
  InvalidList,
} from './dataset-parts.js';

function DatasetsTable({ datasets }: { datasets: readonly DatasetSummary[] }) {
  if (datasets.length === 0) {
    return html`<${Empty}
      title="还没有源数据集"
      hint="用上面的表单新建，或在终端把 DATASET.md + rows.csv 放到 evals/datasets/<name>/；用例模板写 dataset: <name> 即按行展开。"
      cmd="harness dataset list"
    />`;
  }
  return html`<div class="table-wrap"><table class="tbl">
    <thead>
      <tr>
        <th>数据集</th>
        <th>描述</th>
        <th>行数</th>
        <th>列</th>
        <th>task 模板</th>
        <th>指纹</th>
        <th></th>
      </tr>
    </thead>
    <tbody>
      ${datasets.map(
        (d) => html`<tr
          class="click"
          onClick=${() => navigate(`#/datasets/${encodeURIComponent(d.name)}`)}
        >
          <td class="name">${d.name}</td>
          <td>${d.description ?? '—'}</td>
          <td class="num">${d.rowCount}</td>
          <td class="nowrap">${d.columns.join(', ')}</td>
          <td class="ops-cell">${d.task}</td>
          <td class="nowrap">${d.fingerprint.slice(0, 10)}</td>
          <td class="nowrap"><a class="chip" href=${`#/datasets/${encodeURIComponent(d.name)}`}>打开 →</a></td>
        </tr>`,
      )}
    </tbody>
  </table></div>`;
}

function CreatePanel({
  canOperate,
  onCreated,
}: {
  canOperate: boolean;
  onCreated: (name: string) => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [task, setTask] = useState('');
  const [rows, setRows] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const body: Record<string, unknown> = {
        name: name.trim(),
        task,
        rows,
      };
      if (description.trim() !== '') body.description = description.trim();
      const r = await writeJson<{ name: string }>('POST', '/api/datasets', body);
      toast(`已新建数据集 ${r.name}`);
      setName('');
      setDescription('');
      setTask('');
      setRows('');
      onCreated(r.name);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return html`<${Panel}
    title="新建数据集"
    hint="源资产写到 evals/datasets/<name>/（DATASET.md + rows.csv）；第一列是行主键，task 里的 {{列名}} 按行替换"
  >
    <div class="ops-form">
      <label>
        <span>名称（字母/数字/下划线/连字符）</span>
        <input
          type="text"
          placeholder="例如 faq-basic"
          value=${name}
          onInput=${(e: Event) => setName((e.target as HTMLInputElement).value)}
        />
      </label>
      <label>
        <span>描述（可选）</span>
        <input
          type="text"
          value=${description}
          onInput=${(e: Event) => setDescription((e.target as HTMLInputElement).value)}
        />
      </label>
      <label class="wide">
        <span>task 模板（每行采集时发出去的任务；用 {{列名}} 引用行里的值）</span>
        <textarea
          class="mono-area"
          rows="2"
          placeholder="例如 回答用户问题：{{q}}"
          value=${task}
          onInput=${(e: Event) => setTask((e.target as HTMLTextAreaElement).value)}
        ></textarea>
      </label>
      <label class="wide">
        <span>rows.csv（表头 + 数据行；第一列是行主键）</span>
        <textarea
          class="mono-area"
          rows="5"
          placeholder=${'key,q\nr1,你好\nr2,再见'}
          value=${rows}
          onInput=${(e: Event) => setRows((e.target as HTMLTextAreaElement).value)}
        ></textarea>
      </label>
      <button class="ghost primary" disabled=${busy || !canOperate} onClick=${() => void create()}>
        ${busy ? '创建中…' : '新建数据集'}
      </button>
    </div>
    ${
      !canOperate
        ? html`<div class="hint mt8">需要先登录：<a href="#/ops">到操作台登录</a>（会话 cookie + CSRF 后才能写）</div>`
        : null
    }
    <${OpsError} error=${error} />
  </${Panel}>`;
}

export function DatasetsView() {
  const [nonce, setNonce] = useState(0);
  const res = useResource(() => api<DatasetListResponse>('/api/datasets?limit=20'), [nonce]);
  const sess = useResource(() => fetchSession().catch(() => null), [nonce]);
  const bump = (): void => setNonce((n) => n + 1);
  useEffect(() => {
    const t = setInterval(() => setNonce((n) => n + 1), 2500);
    return () => clearInterval(t);
  }, []);
  const session = sess.data ?? null;
  const canOperate =
    session === null || session.authenticated === true || session.authEnabled === false;
  return html`<${Loadable}
    res=${res}
    render=${(d: DatasetListResponse) => {
      const active = d.runs.filter((r) => r.status === 'running').length;
      return html`<div class="stack">
        <${Cards}>
          <${Card} label="源数据集" value=${String(d.datasets.length)} hint="evals/datasets/<name>/" />
          <${Card}
            label="样本行合计"
            value=${String(d.datasets.reduce((n, x) => n + x.rowCount, 0))}
            hint="每行一条样本（task 按列替换）"
          />
          <${Card}
            label="最近采集"
            value=${String(d.runs.length)}
            hint=${active > 0 ? `${active} 次运行中（页面 2.5 秒轮询）` : '落盘在 .workspace/datasets/'}
            tone=${active > 0 ? 'warn' : ''}
          />
          <${Card}
            label="无效文件"
            value=${String(d.invalid.length + d.invalidRuns.length)}
            hint="读不出来的源/采集文件（不阻塞页面）"
            tone=${d.invalid.length + d.invalidRuns.length > 0 ? 'bad' : ''}
          />
        </${Cards}>
        <${Panel}
          title="数据集"
          hint="行式样本资产：采集跑输出 → 人工标注 pass/fail → 失败行回流成用例；用例模板写 dataset: <name> 按行展开"
          flush
        >
          <${DatasetsTable} datasets=${d.datasets} />
        </${Panel}>
        <${InvalidList} title="无效数据集目录" items=${d.invalid} />
        <${InvalidList} title="无效采集记录" items=${d.invalidRuns} />
        <${CreatePanel} canOperate=${canOperate} onCreated=${() => bump()} />
        <${Panel} title="最近采集" hint="跨数据集，新在前；点一行看逐行输出与标注" flush>
          <${DatasetRunsTable} runs=${d.runs} showDataset=${true} />
        </${Panel}>
      </div>`;
    }}
  />`;
}
