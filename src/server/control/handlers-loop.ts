/**
 * 在线闭环的 HTTP 处理器：状态 + 就绪度（校准 / 待批 / 最新报告）、启动、停止。
 *
 * 就绪度在服务端合成（与概览同一立场）：一次取齐，页面只渲染一个快照，不会出现
 * 「待批 2 条」但点进去 0 条的错位。校准读数坏了（坏文件）不让整页打不开，单独带
 * `calibrationError`。
 */
import { HarnessError } from '../../errors.js';
import type { RouteDef } from '../routes.js';
import { listPending } from './approvals.js';
import { recordAudit } from './audit.js';
import { goldView } from './gold.js';
import { type Call, ok, type Reply } from './runtime.js';

interface CalibrationReadiness {
  readonly entries: number;
  readonly minEntries: number;
  readonly minAgreement: number;
  readonly enoughEntries: boolean;
  readonly latest: {
    readonly model: string;
    readonly agreement: number;
    readonly report: string;
    readonly at: string | undefined;
  } | null;
  readonly ready: boolean;
}

async function calibrationOf(call: Call): Promise<{
  calibration: CalibrationReadiness | null;
  calibrationError?: string;
}> {
  try {
    const gold = await goldView(call.rt.config, call.rt.store);
    const c = gold.calibration;
    const latest =
      c.latest === null
        ? null
        : {
            model: c.latest.model,
            agreement: c.latest.agreement,
            report: c.latest.report,
            at: c.latest.at,
          };
    return {
      calibration: {
        entries: c.entries,
        minEntries: c.minEntries,
        minAgreement: c.minAgreement,
        enoughEntries: c.enoughEntries,
        latest,
        ready: c.enoughEntries && latest !== null && latest.agreement >= c.minAgreement,
      },
    };
  } catch (e) {
    return {
      calibration: null,
      calibrationError: e instanceof Error ? e.message : String(e),
    };
  }
}

async function loopView(call: Call): Promise<Record<string, unknown>> {
  const { rt } = call;
  const status = rt.loop.status();
  const [cal, reports, pending] = await Promise.all([
    calibrationOf(call),
    rt.store.runs({ limit: 1 }).catch(() => null),
    Promise.resolve(listPending(rt.config)),
  ]);
  const latest = reports?.items[0] ?? null;
  const remote = rt.config.remote;
  return {
    ...status,
    remote:
      remote === undefined
        ? null
        : {
            url: remote.url,
            variant: remote.variant ?? null,
            allowStaging: remote.allowStaging,
            prompts: Object.keys(remote.prompts),
          },
    readiness: {
      ...cal,
      latestReport:
        latest === null
          ? null
          : {
              name: latest.name,
              passRate: latest.passRate,
              passed: latest.passed,
              total: latest.total,
              costUsd: latest.costUsd,
              finishedAt: latest.finishedAt,
            },
      pendingApprovals: pending.records.length,
      pendingIds: pending.records.map((r) => r.id),
      workerRunning: pending.workerRunning,
    },
  };
}

export async function handleLoopRoute(route: RouteDef, call: Call): Promise<Reply> {
  const { rt, who, body } = call;
  if (route.method === 'GET' && route.path === '/api/loop') {
    return ok(await loopView(call));
  }
  if (route.method === 'POST' && route.path === '/api/loop') {
    const run = rt.loop.start(body, who.name);
    recordAudit(rt.config, who, {
      action: 'loop.start',
      target: run.id,
      detail: { params: run.params },
    });
    return ok({ run });
  }
  if (route.method === 'POST' && route.path === '/api/loop/stop') {
    const run = rt.loop.stop();
    recordAudit(rt.config, who, { action: 'loop.stop', target: run.id });
    return ok({ stopped: run.id });
  }
  if (route.method === 'GET' && route.path === '/api/loop/:id') {
    const id = call.params.id ?? '';
    const run = rt.loop.get(id);
    if (run === null) throw new HarnessError('control.not_found', `没有这条闭环运行：${id}`);
    // 只回这条运行自己涉及、此刻仍在待批目录里的提案（已处理的会从目录移除）
    const ids = new Set<string>(run.pendingIds ?? []);
    for (const s of run.stages) for (const pid of s.pendingIds ?? []) ids.add(pid);
    const approvals =
      ids.size === 0 ? [] : listPending(rt.config).records.filter((r) => ids.has(r.id));
    return ok({ run, approvals });
  }
  return { status: 404, json: { error: `没有处理器：${route.method} ${route.path}` } };
}
