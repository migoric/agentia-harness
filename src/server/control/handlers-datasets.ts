/**
 * 数据集的 HTTP 处理器：源资产（列表 / 详情 / 新建 / 保存）→ 按行采集（job）→
 * 人工标注 → 失败行回流成用例。
 *
 * 与 `handlers-bench.ts` 同一立场：读侧只读 `.workspace/datasets/`，采集记录还停在
 * running 但关联 job 已终态/不在内存（服务重启标成 job.interrupted）时按**读侧降级**
 * 报成 failed，不改文件。写路径（保存源 / 标注 / 回流）的锁与乐观锁都在业务函数里。
 */
import { HarnessError } from '../../errors.js';
import {
  isSafeRunId,
  labelsView,
  readAllDatasetRuns,
  readDatasetRun,
} from '../../evals/dataset/store.js';
import type { DatasetRun } from '../../evals/dataset/types.js';
import { numberParam } from '../reply.js';
import type { RouteDef } from '../routes.js';
import { recordAudit } from './audit.js';
import { harvestDatasetRows, saveDatasetLabels } from './dataset-ops.js';
import { getDatasetDetail, listDatasetItems, saveDatasetSource } from './dataset-source.js';
import { type Call, ok, type Reply } from './runtime.js';

function liveView(call: Call, run: DatasetRun): DatasetRun {
  if (run.status !== 'running' || run.jobId === undefined) return run;
  const job = call.rt.jobs.get(run.jobId);
  if (job !== undefined && (job.status === 'queued' || job.status === 'running')) return run;
  const code = job?.error?.code ?? 'job.missing';
  return {
    ...run,
    status: 'failed',
    stopReason: 'error',
    error: run.error ?? `采集任务已终止但记录停在 running（${code}）—— 跑完了哪些行看 rows`,
    finishedAt: run.finishedAt ?? job?.finishedAt ?? new Date().toISOString(),
  };
}

export function handleDatasetRoute(route: RouteDef, call: Call): Reply {
  const { rt, who, body, params, url } = call;
  const name = params.name ?? '';
  const runId = params.runId ?? '';
  const path = route.path;
  if (route.method === 'GET' && path === '/api/datasets') {
    const limit = Math.max(1, Math.min(100, numberParam(url.searchParams, 'limit') ?? 20));
    const recent = readAllDatasetRuns(rt.config, limit);
    return ok({
      ...listDatasetItems(rt.config),
      runs: recent.runs.map((r) => liveView(call, r)),
      invalidRuns: recent.invalid,
    });
  }
  if (route.method === 'POST' && path === '/api/datasets') {
    const saved = saveDatasetSource(rt.config, { ...body, create: true });
    rt.refreshAssets();
    recordAudit(rt.config, who, {
      action: 'dataset.create',
      target: saved.name,
      detail: { file: saved.file, rows: saved.dataset.rowCount },
    });
    return ok(saved);
  }
  if (route.method === 'GET' && path === '/api/datasets/:name') {
    const detail = getDatasetDetail(rt.config, name);
    return ok({ ...detail, runs: detail.runs.map((r) => liveView(call, r)) });
  }
  if (route.method === 'PUT' && path === '/api/datasets/:name') {
    const saved = saveDatasetSource(rt.config, { ...body, name, create: false });
    rt.refreshAssets();
    recordAudit(rt.config, who, {
      action: 'dataset.save',
      target: saved.name,
      detail: { file: saved.file, rows: saved.dataset.rowCount },
    });
    return ok(saved);
  }
  if (route.method === 'POST' && path === '/api/datasets/:name/runs') {
    const job = rt.jobs.start('dataset', { ...body, name }, who.name);
    recordAudit(rt.config, who, {
      action: 'dataset.start',
      target: job.id,
      detail: { dataset: name, params: job.params },
    });
    return ok({ job });
  }
  if (route.method === 'GET' && path === '/api/datasets/:name/runs/:runId') {
    const run = isSafeRunId(runId) ? readDatasetRun(rt.config, name, runId) : null;
    if (run === null) throw new HarnessError('control.not_found', `没有这条采集记录：${runId}`);
    return ok({ run: liveView(call, run), labels: labelsView(rt.config, name, runId) });
  }
  if (route.method === 'PUT' && path === '/api/datasets/:name/runs/:runId/labels') {
    const saved = saveDatasetLabels(rt.config, {
      name,
      runId,
      changes: body.changes,
      fingerprint: body.fingerprint,
      by: who.name,
    });
    recordAudit(rt.config, who, {
      action: 'dataset.label',
      target: `${name}/${runId}`,
      detail: { changed: saved.changed, fingerprint: saved.fingerprint },
    });
    return ok(saved);
  }
  if (route.method === 'POST' && path === '/api/datasets/:name/runs/:runId/harvest') {
    const r = harvestDatasetRows(rt.config, { name, runId, keys: body.keys, by: who.name });
    rt.refreshAssets();
    recordAudit(rt.config, who, {
      action: 'dataset.harvest',
      target: `${name}/${runId}`,
      detail: { created: r.created.map((c) => c.name) },
    });
    return ok(r);
  }
  return { status: 404, json: { error: `没有处理器：${route.method} ${route.path}` } };
}
