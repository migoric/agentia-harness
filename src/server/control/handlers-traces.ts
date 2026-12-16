/**
 * 线上 trace 的 HTTP 面：OTLP 摄入（`POST /v1/traces`）、摘要列表、以及把一条
 * trace 回流成用例草稿（与 `harness harvest` 同一套 `harvestCase` 口径）。
 *
 * 为什么 `POST /v1/traces` 挂在控制面上而不是只读面：它是**写**（往 `traces.jsonl`
 * 追加），必须走鉴权；agentia-service 的 OTLP 导出器支持自定义 headers，配
 * `OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer <token>` 即可。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HarnessError } from '../../errors.js';
import { harvestCase } from '../../evals/case/harvest.js';
import { loadEvalCases } from '../../evals/case/load.js';
import { findTraceInFile, ingestOtlp, listTraceSummaries } from '../otlp-store.js';
import { numberParam } from '../reply.js';
import type { RouteDef } from '../routes.js';
import { recordAudit } from './audit.js';
import { type Call, ok, type Reply } from './runtime.js';

export function handleTraceRoute(route: RouteDef, call: Call): Reply {
  const { rt, who, body, params, url } = call;
  if (route.method === 'POST' && route.path === '/v1/traces') {
    const r = ingestOtlp(rt.config, body);
    if (r.accepted > 0) {
      recordAudit(rt.config, who, {
        action: 'trace.ingest',
        target: `${r.accepted} traces`,
        detail: {
          accepted: r.accepted,
          duplicates: r.duplicates,
          traceIds: r.traceIds.slice(0, 20),
        },
      });
    }
    // OTLP/HTTP 成功响应：空 partialSuccess = 全部接收（见 agentia otlp-partial.ts）
    return ok({ partialSuccess: {} });
  }
  if (route.method === 'GET' && route.path === '/api/traces') {
    const limit = numberParam(url.searchParams, 'limit') ?? 20;
    const raw = url.searchParams.get('status');
    const status = raw === 'ok' || raw === 'error' ? raw : undefined;
    return ok(
      listTraceSummaries(rt.config, { limit, ...(status !== undefined ? { status } : {}) }),
    );
  }
  if (route.method === 'POST' && route.path === '/api/traces/:id/harvest') {
    const task = typeof body.task === 'string' ? body.task.trim() : '';
    if (task === '') {
      throw new HarnessError(
        'control.invalid',
        'harvest 需要 task：trace 里没有任务原文（记的是行为，不是需求）',
      );
    }
    const name =
      typeof body.name === 'string' && body.name.trim() !== '' ? body.name.trim() : undefined;
    const trace = findTraceInFile(rt.config, params.id ?? '');
    const assets = rt.refreshAssets();
    const made = harvestCase(trace, task, {
      ...(name !== undefined ? { name } : {}),
      skillNames: new Set(assets.skills.map((s) => s.name)),
    });
    const dir = rt.config.evalsDir;
    mkdirSync(dir, { recursive: true });
    const clash = loadEvalCases(dir).find((c) => c.name === made.name);
    if (clash !== undefined) {
      throw new HarnessError(
        'control.conflict',
        `用例名 "${made.name}" 已被 ${clash.path} 占用 —— 拒绝生成同名用例（可传 name 换个名字）`,
      );
    }
    const file = join(dir, `${made.name}.md`);
    try {
      writeFileSync(file, made.text, { encoding: 'utf8', flag: 'wx' });
    } catch (e) {
      throw new HarnessError(
        'control.conflict',
        `写用例失败 ${made.name}.md：${e instanceof Error ? e.message : String(e)}`,
        e,
      );
    }
    rt.refreshAssets();
    recordAudit(rt.config, who, {
      action: 'trace.harvest',
      target: made.name,
      detail: { traceId: trace.traceId, path: `evals/${made.name}.md` },
    });
    return ok({ path: file, name: made.name, summary: made.summary, traceId: trace.traceId });
  }
  return { status: 404, json: { error: `没有处理器：${route.method} ${route.path}` } };
}
