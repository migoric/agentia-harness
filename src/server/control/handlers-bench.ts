/**
 * 基准跑分的 HTTP 处理器：列表 / 详情 / 发起（落到任务队列的 benchmark job）。
 *
 * 读侧只读 `.workspace/benchmarks/`（不写盘）；唯一的不一致是「记录还停在 running、
 * 但关联的 job 已经终态/不在内存里」（典型是服务重启把它标成 job.interrupted）——
 * 这里按**读侧降级**报成 failed，不改文件，避免页面永远显示「进行中」。
 */

import { HarnessError } from '../../errors.js';
import { readBenchRun, readBenchRuns } from '../../evals/bench/store.js';
import type { BenchRun } from '../../evals/bench/types.js';
import { numberParam } from '../reply.js';
import type { RouteDef } from '../routes.js';
import { recordAudit } from './audit.js';
import { type Call, ok, type Reply } from './runtime.js';

function liveView(call: Call, run: BenchRun): BenchRun {
  if (run.status !== 'running' || run.jobId === undefined) return run;
  const job = call.rt.jobs.get(run.jobId);
  if (job !== undefined && (job.status === 'queued' || job.status === 'running')) return run;
  const code = job?.error?.code ?? 'job.missing';
  return {
    ...run,
    status: 'failed',
    stopReason: 'error',
    error: run.error ?? `跑分任务已终止但记录停在 running（${code}）—— 跑完了几个臂看 results`,
    finishedAt: run.finishedAt ?? job?.finishedAt ?? new Date().toISOString(),
  };
}

export function handleBenchRoute(route: RouteDef, call: Call): Reply {
  const { rt, who, body, url } = call;
  if (route.method === 'GET' && route.path === '/api/benchmark') {
    const limit = Math.max(1, Math.min(100, numberParam(url.searchParams, 'limit') ?? 20));
    const list = readBenchRuns(rt.config);
    return ok({
      runs: list.runs.slice(0, limit).map((r) => liveView(call, r)),
      invalid: list.invalid,
    });
  }
  if (route.method === 'POST' && route.path === '/api/benchmark') {
    const job = rt.jobs.start('benchmark', body, who.name);
    recordAudit(rt.config, who, {
      action: 'benchmark.start',
      target: job.id,
      detail: { params: job.params },
    });
    return ok({ job });
  }
  if (route.method === 'GET' && route.path === '/api/benchmark/:id') {
    const id = call.params.id ?? '';
    const run = readBenchRun(rt.config, id);
    if (run === null) throw new HarnessError('control.not_found', `没有这条跑分记录：${id}`);
    return ok({ run: liveView(call, run) });
  }
  return { status: 404, json: { error: `没有处理器：${route.method} ${route.path}` } };
}
