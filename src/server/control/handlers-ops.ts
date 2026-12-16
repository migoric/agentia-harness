/**
 * 操作面处理器：认证会话 / 标注 / 任务 / 审批 / 审计。
 * 路由匹配与鉴权在 `dispatch.ts`；这里只做「拿到参数 → 调库函数 → 写审计 → 回包」。
 */
import { HarnessError } from '../../errors.js';
import { listReleases } from '../../rsi/accept/releases.js';
import { readWorkerLock } from '../../rsi/record/worker-lock.js';
import { numberParam } from '../reply.js';
import type { RouteDef } from '../routes.js';
import { acceptPendingOnWeb, listPending, rejectPendingOnWeb } from './approvals.js';
import { readAudit, recordAudit } from './audit.js';
import { clearCookie } from './auth.js';
import { goldView, saveGold } from './gold.js';
import { handleBenchRoute } from './handlers-bench.js';
import { handleDatasetRoute } from './handlers-datasets.js';
import { handleLoopRoute } from './handlers-loop.js';
import { type Call, ok, type Reply } from './runtime.js';

export async function handleOpsRoute(route: RouteDef, call: Call): Promise<Reply> {
  const path = route.path;
  if (path.startsWith('/api/auth/')) return authRoute(path, call);
  if (path === '/api/judge-gold') return goldRoute(route.method, call);
  if (path === '/api/loop' || path.startsWith('/api/loop/')) return handleLoopRoute(route, call);
  if (path === '/api/benchmark' || path.startsWith('/api/benchmark/')) {
    return handleBenchRoute(route, call);
  }
  if (path === '/api/datasets' || path.startsWith('/api/datasets/')) {
    return handleDatasetRoute(route, call);
  }
  if (path === '/api/releases') return releasesRoute(route, call);
  if (path.startsWith('/api/jobs')) return jobsRoute(route, call);
  if (path.startsWith('/api/approvals')) return approvalsRoute(route, call);
  if (path === '/api/audit') return auditRoute(call);
  return { status: 404, json: { error: `没有处理器：${path}` } };
}

function authRoute(path: string, call: Call): Reply {
  const { req, rt, who } = call;
  if (path === '/api/auth/logout') {
    if (!rt.auth.csrfOk(req, who)) {
      throw new HarnessError('control.forbidden', '登出需要有效的 x-csrf-token');
    }
    rt.auth.logout(req);
    recordAudit(rt.config, who, { action: 'auth.logout', target: who.name });
    return ok({ authenticated: false }, { 'set-cookie': clearCookie() });
  }
  return { status: 404, json: { error: `没有处理器：${path}` } };
}

async function goldRoute(method: string, call: Call): Promise<Reply> {
  const { rt, who, body } = call;
  if (method === 'GET') return ok(await goldView(rt.config, rt.store));
  const saved = await saveGold(rt.config, rt.store, body);
  recordAudit(rt.config, who, {
    action: 'label.save',
    target: saved.view.file,
    detail: { entries: saved.changed },
  });
  return ok({ changed: saved.changed, view: saved.view });
}

function jobsRoute(route: RouteDef, call: Call): Reply {
  const { rt, who, body, params, url } = call;
  const jobs = rt.jobs;
  if (route.method === 'GET' && route.path === '/api/jobs') {
    return ok({ jobs: jobs.list(numberParam(url.searchParams, 'limit') ?? 20) });
  }
  if (route.method === 'POST' && route.path === '/api/jobs') {
    const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
    if (kind === '')
      throw new HarnessError(
        'control.invalid',
        '需要 kind（eval / rsi / regress / draft / benchmark / dataset / release）',
      );
    const raw = (body.params ?? {}) as Record<string, unknown>;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new HarnessError('control.invalid', 'params 必须是对象');
    }
    const job = jobs.start(kind, raw, who.name);
    recordAudit(rt.config, who, {
      action: 'job.start',
      target: job.id,
      detail: { kind, params: job.params },
    });
    return ok({ job });
  }
  const id = params.id ?? '';
  if (route.method === 'GET') {
    const job = jobs.get(id);
    if (job === undefined) throw new HarnessError('control.not_found', `没有这个任务：${id}`);
    return ok({ job });
  }
  if (route.method === 'POST' && route.path.endsWith('/cancel')) {
    const job = jobs.cancel(id);
    recordAudit(rt.config, who, { action: 'job.cancel', target: id });
    return ok({ job });
  }
  return { status: 404, json: { error: `没有处理器：${route.method} ${route.path}` } };
}

function releasesRoute(route: RouteDef, call: Call): Reply {
  const { rt, who, body, url } = call;
  if (route.method === 'GET') {
    const limit = numberParam(url.searchParams, 'limit') ?? 50;
    const remote = rt.config.remote;
    return ok({
      releases: listReleases(rt.config, limit),
      remote:
        remote === undefined
          ? null
          : {
              url: remote.url,
              variant: remote.variant ?? null,
              allowStaging: remote.allowStaging,
              prompts: Object.keys(remote.prompts),
            },
    });
  }
  if (route.method === 'POST') {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new HarnessError('control.invalid', '请求体必须是对象（{action, remote?, ...}）');
    }
    const job = rt.jobs.start('release', body as Record<string, unknown>, who.name);
    recordAudit(rt.config, who, {
      action: 'release.start',
      target: job.id,
      detail: { params: job.params },
    });
    return ok({ job });
  }
  return { status: 404, json: { error: `没有处理器：${route.method} ${route.path}` } };
}

function approvalsRoute(route: RouteDef, call: Call): Reply {
  const { rt, who, body, params } = call;
  if (route.method === 'GET') {
    const state = readWorkerLock(rt.config);
    return ok({ ...listPending(rt.config), workerRunning: state?.alive ?? false });
  }
  const id = params.id ?? '';
  if (route.path.endsWith('/accept')) {
    const note = typeof body.note === 'string' ? body.note : undefined;
    const r = acceptPendingOnWeb(rt.config, id, note);
    rt.refreshAssets();
    recordAudit(rt.config, who, { action: 'approval.accept', target: id, detail: r });
    // 在线闭环若正停在这条待批上：刷新快照之后放行，让它接着跑采纳后验证评测
    rt.loop.approvalResolved(id, 'accepted');
    return ok(r);
  }
  if (route.path.endsWith('/reject')) {
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    const r = rejectPendingOnWeb(rt.config, id);
    recordAudit(rt.config, who, {
      action: 'approval.reject',
      target: id,
      detail: { ...r, ...(reason !== undefined ? { reason } : {}) },
    });
    rt.loop.approvalResolved(id, 'rejected');
    return ok(r);
  }
  return { status: 404, json: { error: `没有处理器：${route.path}` } };
}

function auditRoute(call: Call): Reply {
  const limit = numberParam(call.url.searchParams, 'limit') ?? 100;
  return ok(readAudit(call.rt.config, limit));
}
