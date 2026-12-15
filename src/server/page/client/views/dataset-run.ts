/** 单次采集运行详情：逐行输出 → 人工 pass/fail 标注 → 失败行回流成用例 */
import { useEffect, useState } from 'preact/hooks';
import { api, toast } from '../api.js';
import { DetailHead, Loadable } from '../common.js';
import { useResource } from '../context.js';
import { when } from '../format.js';
import { html } from '../html.js';
import { fetchSession, writeJson } from '../ops-api.js';
import { OpsError } from '../ops-ui.js';
import { Card, Cards, Kv, Panel, Pill } from '../ui.js';
import {
  type DatasetRun,
  type DatasetRunResponse,
  type LabelVerdict,
  runBadges,
  runCostText,
  runCounts,
  tokText,
} from './dataset-parts.js';
import {
  type CreatedCase,
  countFails,
  type EditState,
  HarvestedPanel,
  RowsPanel,
} from './dataset-run-parts.js';

function RunSummary({ run }: { run: DatasetRun }) {
  const c = runCounts(run);
  return html`<${Panel}
    title="概览"
    badges=${runBadges(run)}
    hint=${run.status === 'running' ? '每跑完一行就落盘一次；页面 2 秒轮询' : undefined}
  >
    <${Cards}>
      <${Card}
        label="已跑 / 计划"
        value=${`${run.rows.length} / ${run.rowKeys.length}`}
        hint="行级结果已落盘 / 本次计划"
      />
      <${Card} label="正常收尾" value=${String(c.ok)} hint="agent 正常结束（不等于答对）" tone=${c.ok > 0 ? 'ok' : ''} />
      <${Card}
        label="失败 / 取消"
        value=${`${c.failed} / ${c.cancelled}`}
        hint="抛错 / 超时 / 取消"
        tone=${c.failed > 0 ? 'bad' : ''}
      />
      <${Card}
        label="tokens"
        value=${tokText(run)}
        hint=${run.rows.some((r) => r.costKnown) ? runCostText(run) : '成本未知'}
      />
    </${Cards}>
    ${
      run.error !== undefined
        ? html`<div class="mt10">
          <${Pill} text="原因" kind="bad" /><span class="ops-cell bad"> ${run.error}</span>
        </div>`
        : null
    }
  </${Panel}>`;
}

function RunParams({ run }: { run: DatasetRun }) {
  const p = run.params;
  return html`<${Panel}
    title="参数与指纹"
    hint="采集只执行、不做断言；回答对不对由下面的人工标注判定"
  >
    <${Kv}
      pairs=${[
        ['only', p.only !== undefined ? p.only.join(', ') : null],
        ['concurrency', p.concurrency !== undefined ? String(p.concurrency) : null],
        ['timeoutMs', p.timeoutMs !== undefined ? String(p.timeoutMs) : null],
        ['retries', p.retries !== undefined ? String(p.retries) : null],
        ['agent', p.agent ?? null],
        ['数据集指纹', run.datasetFingerprint],
        ['资产指纹', run.assetFingerprint],
        ['rowKeys', run.rowKeys.join(', ')],
        ['关联任务', run.jobId !== undefined ? html`<a href="#/ops/jobs">${run.jobId}</a>` : null],
      ]}
    />
  </${Panel}>`;
}

export function DatasetRunView({ name, runId }: { name: string; runId: string }) {
  const [nonce, setNonce] = useState(0);
  const [edits, setEdits] = useState<Record<string, EditState>>({});
  const [saving, setSaving] = useState(false);
  const [harvestingKey, setHarvestingKey] = useState<string | null>(null);
  const [created, setCreated] = useState<readonly CreatedCase[]>([]);
  const [error, setError] = useState<string | null>(null);
  const res = useResource(
    () =>
      api<DatasetRunResponse>(
        `/api/datasets/${encodeURIComponent(name)}/runs/${encodeURIComponent(runId)}`,
      ),
    [name, runId, nonce],
  );
  const sess = useResource(() => fetchSession().catch(() => null), [nonce]);
  const bump = (): void => setNonce((n) => n + 1);
  const status = res.data?.run.status;
  useEffect(() => {
    if (status !== 'running') return;
    const t = setInterval(() => setNonce((n) => n + 1), 2000);
    return () => clearInterval(t);
  }, [status]);
  const session = sess.data ?? null;
  const canOperate =
    session === null || session.authenticated === true || session.authEnabled === false;

  const cancel = async (run: DatasetRun): Promise<void> => {
    if (run.jobId === undefined) return;
    setError(null);
    try {
      await writeJson('POST', `/api/jobs/${encodeURIComponent(run.jobId)}/cancel`, {});
      toast('已请求取消采集');
      bump();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const saveLabels = async (data: DatasetRunResponse): Promise<void> => {
    const changes = Object.entries(edits).map(([key, e]) => ({
      key,
      verdict: e.verdict,
      note: e.note.trim() === '' ? null : e.note,
    }));
    if (changes.length === 0) return;
    setSaving(true);
    setError(null);
    try {
      const r = await writeJson<{ changed: number }>(
        'PUT',
        `/api/datasets/${encodeURIComponent(name)}/runs/${encodeURIComponent(runId)}/labels`,
        { changes, fingerprint: data.labels.fingerprint },
      );
      setEdits({});
      toast(`已保存 ${r.changed} 行标注`);
      bump();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const harvest = async (keys?: readonly string[]): Promise<void> => {
    const tag = keys === undefined ? 'all' : (keys[0] ?? 'all');
    setHarvestingKey(tag);
    setError(null);
    try {
      const r = await writeJson<{ created: readonly CreatedCase[] }>(
        'POST',
        `/api/datasets/${encodeURIComponent(name)}/runs/${encodeURIComponent(runId)}/harvest`,
        keys !== undefined ? { keys } : {},
      );
      setCreated([...created, ...r.created]);
      toast(`已回流 ${r.created.length} 条用例：${r.created.map((c) => c.name).join(', ')}`);
      bump();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setHarvestingKey(null);
    }
  };

  return html`<${Loadable}
    res=${res}
    render=${(data: DatasetRunResponse) => {
      const { run, labels } = data;
      return html`<div class="stack">
        <${DetailHead}
          title=${`采集 ${run.id}`}
          meta=${`数据集 ${name} · 发起于 ${when(run.createdAt)} · 由 ${run.requestedBy}${
            run.finishedAt !== undefined ? ` · 结束于 ${when(run.finishedAt)}` : ''
          }`}
          backHref=${`#/datasets/${encodeURIComponent(name)}`}
          backLabel=${`返回数据集 ${name}`}
          actions=${html`<div class="chips">
            ${
              run.status === 'running' && run.jobId !== undefined
                ? html`<button class="ghost" disabled=${!canOperate} onClick=${() => void cancel(run)}>
                  取消采集
                </button>`
                : null
            }
            ${run.jobId !== undefined ? html`<a class="chip" href="#/ops/jobs">任务页</a>` : null}
            <a class="chip" href=${`#/datasets/${encodeURIComponent(name)}`}>再采一次</a>
          </div>`}
        />
        <${OpsError} error=${error} />
        <${RunSummary} run=${run} />
        <${RowsPanel}
          name=${name}
          run=${run}
          labels=${labels.labels}
          edits=${edits}
          canOperate=${canOperate}
          saving=${saving}
          harvestingKey=${harvestingKey}
          failCount=${countFails(run, labels.labels, edits)}
          onEdit=${(key: string, verdict: LabelVerdict, note: string) =>
            setEdits((prev) => ({ ...prev, [key]: { verdict, note } }))}
          onSave=${() => void saveLabels(data)}
          onHarvest=${(keys?: readonly string[]) => void harvest(keys)}
        />
        <${HarvestedPanel} created=${created} />
        <${RunParams} run=${run} />
      </div>`;
    }}
  />`;
}
