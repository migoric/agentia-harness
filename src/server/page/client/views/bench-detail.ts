/** 单次跑分详情：概览读数 / 跑分榜 / 逐用例矩阵 / 按 tag 分片 / 参数与指纹 */
import { useEffect, useState } from 'preact/hooks';
import { api, toast } from '../api.js';
import { DetailHead, Loadable } from '../common.js';
import { useResource } from '../context.js';
import { pct, when } from '../format.js';
import { type ComponentChildren, html } from '../html.js';
import { fetchSession, writeJson } from '../ops-api.js';
import { OpsError } from '../ops-ui.js';
import { Kv, Panel, Pill, Table } from '../ui.js';
import {
  type BenchArmResult,
  type BenchCaseCell,
  type BenchDetailResponse,
  type BenchRun,
  Leaderboard,
  RunCards,
  runBadges,
} from './bench-parts.js';

export function BenchDetailView({ id }: { id: string }) {
  const [nonce, setNonce] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const res = useResource(
    () => api<BenchDetailResponse>(`/api/benchmark/${encodeURIComponent(id)}`),
    [id, nonce],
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

  const cancel = async (run: BenchRun): Promise<void> => {
    if (run.jobId === undefined) return;
    setBusy(true);
    setError(null);
    try {
      await writeJson('POST', `/api/jobs/${encodeURIComponent(run.jobId)}/cancel`, {});
      toast('已请求取消跑分');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      bump();
    }
  };

  return html`<${Loadable}
    res=${res}
    render=${({ run }: BenchDetailResponse) => html`<div class="stack">
      <${DetailHead}
        title=${`跑分 ${run.id}`}
        meta=${`发起于 ${when(run.createdAt)} · 由 ${run.requestedBy} 提交${
          run.finishedAt !== undefined ? ` · 结束于 ${when(run.finishedAt)}` : ''
        }`}
        backHref="#/benchmark"
        backLabel="返回基准跑分"
        actions=${html`<div class="chips">
          ${
            run.status === 'running' && run.jobId !== undefined
              ? html`<button class="ghost" disabled=${busy || !canOperate} onClick=${() => void cancel(run)}>
                ${busy ? '取消中…' : '取消跑分'}
              </button>`
              : null
          }
          ${run.jobId !== undefined ? html`<a class="chip" href="#/ops/jobs">任务页</a>` : null}
          <a class="chip" href="#/benchmark">再跑一次</a>
        </div>`}
      />
      <${OpsError} error=${error} />
      <${Panel}
        title="概览"
        badges=${runBadges(run)}
        hint=${run.status === 'running' ? '每跑完一个 arm 就落盘一次；页面 2 秒轮询' : undefined}
      >
        <${RunCards} run=${run} />
        ${
          run.error !== undefined
            ? html`<div class="mt10">
              <${Pill} text="原因" kind="bad" /><span class="ops-cell bad"> ${run.error}</span>
            </div>`
            : null
        }
      </${Panel}>
      <${Panel} title="跑分榜" hint="通过率降序；同率比成本，再比 p95 耗时；每臂都有自己的标准评测报告">
        <${Leaderboard} run=${run} />
      </${Panel}>
      <${MatrixPanel} run=${run} />
      <${TagsPanel} run=${run} />
      <${ParamsPanel} run=${run} />
    </div>`}
  />`;
}

function caseCell(c: BenchCaseCell): { readonly text: string; readonly cls: string } {
  const cls = c.passed ? 'ok' : 'bad';
  if (c.samples !== undefined && c.samples > 1) {
    return { text: `${c.passedSamples ?? '?'} / ${c.samples}`, cls };
  }
  return { text: c.passed ? '✓' : '✗', cls };
}

function MatrixPanel({ run }: { run: BenchRun }) {
  return html`<${Panel}
    title="逐用例矩阵"
    hint="行 = 冻结用例（按名），列 = arm；✓/✗ 是用例级判定，采样次数 > 1 时显示 通过样本 / 样本数"
  >
    ${
      run.results.length === 0
        ? html`<div class="hint">还没有 arm 出结果：跑完第一个就会出现逐用例对比</div>`
        : html`<${Table}
          headers=${['用例', ...run.results.map((a) => a.label)]}
          rows=${run.cases.map((name) => [
            name,
            ...run.results.map((a) => {
              const c = a.cases.find((x) => x.name === name);
              return c === undefined ? { text: '—', num: true } : caseCell(c);
            }),
          ])}
        />`
    }
  </${Panel}>`;
}

function armTagCell(a: BenchArmResult, tag: string): string {
  if (a.status !== 'ok') return '—';
  const s = a.tags?.find((x) => x.tag === tag);
  return s === undefined ? '—' : `${s.passed}/${s.total} · ${pct(s.passRate)}`;
}

function TagsPanel({ run }: { run: BenchRun }) {
  const tagSet = new Set<string>();
  for (const a of run.results) for (const t of a.tags ?? []) tagSet.add(t.tag);
  const tags = [...tagSet].sort((a, b) => a.localeCompare(b));
  if (tags.length === 0) return null;
  return html`<${Panel}
    title="按 tag 分片"
    hint="同一条用例可以带多个 tag；分片是每个 arm 在该 tag 下的用例级通过率"
  >
    <${Table}
      headers=${['tag', ...run.results.map((a) => a.label)]}
      rows=${tags.map((tag) => [tag, ...run.results.map((a) => armTagCell(a, tag))])}
    />
  </${Panel}>`;
}

function ParamsPanel({ run }: { run: BenchRun }) {
  const p = run.params;
  const pairs: (readonly [string, ComponentChildren] | null)[] = [
    p.models !== undefined ? ['models', p.models.join(', ')] : null,
    p.agents !== undefined ? ['agents', p.agents.join(', ')] : null,
    p.agent !== undefined ? ['agent', p.agent] : null,
    p.only !== undefined ? ['only', p.only.join(', ')] : null,
    p.repeat !== undefined ? ['repeat', String(p.repeat)] : null,
    p.concurrency !== undefined ? ['concurrency', String(p.concurrency)] : null,
    p.timeoutMs !== undefined ? ['timeoutMs', String(p.timeoutMs)] : null,
    p.retries !== undefined ? ['retries', String(p.retries)] : null,
    p.judge !== undefined ? ['judge', p.judge] : null,
    ['冻结用例', run.cases.join(', ')],
    ['用例指纹', run.caseFingerprint],
    ['资产指纹', run.assetFingerprint],
    run.jobId !== undefined ? ['关联任务', html`<a href="#/ops/jobs">${run.jobId}</a>`] : null,
  ];
  return html`<${Panel}
    title="参数与指纹"
    hint="跑分记录落盘在 .workspace/benchmarks/<id>.json；每臂报告在 .workspace/reports/bench--<id>--<arm>.json"
  >
    <${Kv} pairs=${pairs} />
  </${Panel}>`;
}
