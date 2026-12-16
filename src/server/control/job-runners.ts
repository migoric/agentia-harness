/**
 * 可执行任务的**运行体**：eval / regress / draft / benchmark / dataset（rsi 与 release
 * 在 `job-rsi.ts` / `job-release.ts`，这里重导出保持导入面不变）。
 *
 * 与 CLI 命令共用同一批库函数（`runSuite` / `runRounds` / `checkRegression` /
 * `draftCases`），不另写一套判定：判定口径分叉是这个仓最贵的故障。差别只在
 * 「谁出参数、结果怎么返回」—— CLI 打印，这里返回结构化摘要给 job 记录与页面。
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { reportsDir } from '../../config/index.js';
import { runBenchmark } from '../../evals/bench/run.js';
import type { BenchParams } from '../../evals/bench/types.js';
import { runDataset } from '../../evals/dataset/run.js';
import type { DatasetRunParams } from '../../evals/dataset/types.js';
import { appendRun } from '../../evals/report/history.js';
import { assertCasesExist, runSuite } from '../../evals/run/run.js';
import { revertLast } from '../../rsi/accept/accept.js';
import { draftCases } from '../../rsi/case/draft.js';
import { checkRegression, revertPlan } from '../../rsi/verify/regress.js';
import { openRemoteStage, type RemoteSpec } from '../../rsi/verify/remote-session.js';
import { guardTuning, type JobResult, judgeFrom, type RunBase, reportName } from './job-base.js';

export { type JobResult, judgeFrom, type RunBase } from './job-base.js';
export { type ReleaseJobParams, runReleaseJob } from './job-release.js';
export { type RsiJobParams, runRsiJob } from './job-rsi.js';

export interface EvalJobParams {
  readonly only?: readonly string[] | undefined;
  readonly repeat?: number | undefined;
  readonly keepTraces?: boolean | undefined;
  readonly judge?: boolean | string | undefined;
  readonly maxCostUsd?: number | undefined;
  readonly maxTokens?: number | undefined;
  readonly noHistory?: boolean | undefined;
  /** 连远端评测（runner 走 A2A，只读：不写服务、不要求 allowStaging） */
  readonly remote?: RemoteSpec | undefined;
}

export async function runEvalJob(base: RunBase, p: EvalJobParams): Promise<JobResult> {
  assertCasesExist(base.config, p.only);
  const judge = judgeFrom(p.judge, base.config, base.assets, base.agent);
  // 远端评测只读：预检（三方对账）照跑，但不检查 allowStaging，也绝不写服务
  const remote =
    p.remote === undefined
      ? undefined
      : await openRemoteStage({
          config: base.config,
          assets: base.assets,
          spec: p.remote,
          needsStaging: false,
          onNote: (message) => base.onProgress?.(message),
        });
  let cost = 0;
  let tokens = 0;
  const capped = (): boolean =>
    (p.maxCostUsd !== undefined && cost >= p.maxCostUsd) ||
    (p.maxTokens !== undefined && tokens >= p.maxTokens);
  const report = await runSuite({
    config: base.config,
    assets: base.assets,
    ...(base.agent !== undefined ? { agent: base.agent } : {}),
    ...(p.only !== undefined ? { only: p.only } : {}),
    ...(p.keepTraces === true ? { keepTraces: true } : {}),
    ...(p.maxCostUsd !== undefined || p.maxTokens !== undefined
      ? { shouldContinue: () => !capped() }
      : {}),
    onCase: (r) => {
      if (r.costUsd !== undefined) cost += r.costUsd;
      tokens += r.tokens;
      base.onProgress?.(`已跑 ${r.name}（${r.passed ? '通过' : '失败'}）`);
    },
    ...guardTuning(base, judge),
    ...(base.client !== undefined ? { client: base.client } : {}),
    ...(base.signal !== undefined ? { signal: base.signal } : {}),
    ...(remote !== undefined ? { runner: remote.runner } : {}),
  });
  const name = reportName();
  const file = join(reportsDir(base.config), name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  if (p.noHistory !== true) {
    try {
      appendRun(base.config, report, { report: `reports/${name}` });
    } catch {
      // 历史记不上不影响这次评测结论（与 CLI 同一口径）
    }
  }
  return {
    ok: report.passed === report.total,
    summary: {
      report: name,
      total: report.total,
      passed: report.passed,
      passRate: report.passRate,
      tokens: report.tokens,
      costUsd: report.costUsd ?? null,
      costKnown: report.costKnown,
      ...(remote !== undefined ? { remote: true } : {}),
      ...(report.skipped !== undefined ? { skipped: report.skipped } : {}),
      ...(report.judgeCalibration !== undefined
        ? {
            judgeCalibration: {
              model: report.judgeCalibration.model,
              entries: report.judgeCalibration.entries,
              agreement: report.judgeCalibration.agreement,
            },
          }
        : {}),
    },
  };
}

export interface RegressJobParams {
  readonly revert?: boolean | undefined;
}

export async function runRegressJob(base: RunBase, p: RegressJobParams): Promise<JobResult> {
  const report = await checkRegression({
    config: base.config,
    assets: base.assets,
    ...(base.client !== undefined ? { client: base.client } : {}),
    ...(base.signal !== undefined ? { signal: base.signal } : {}),
    ...(base.agent !== undefined ? { agent: base.agent } : {}),
    ...base.tuning,
  });
  const plan = revertPlan(report.regressed, report.flaky);
  let reverted: string | undefined;
  let revertError: string | undefined;
  let revertSkipped: string | undefined;
  if (plan.real.length > 0 && p.revert === true) {
    if (!plan.act) revertSkipped = plan.skip;
    else {
      try {
        reverted = revertLast(base.config, report.proposalId).entry.proposalId;
      } catch (e) {
        revertError = e instanceof Error ? e.message : String(e);
      }
    }
  }
  const bad = plan.real.length > 0 || report.missingCases.length > 0;
  return {
    ok: !bad,
    summary: {
      proposalId: report.proposalId,
      cycleId: report.cycleId,
      expected: report.expected.length,
      actual: report.actual.length,
      regressed: report.regressed.map((r) => r.case),
      flaky: report.flaky,
      missingCases: report.missingCases,
      passRate: report.current.passRate,
      ...(reverted !== undefined ? { reverted } : {}),
      ...(revertError !== undefined ? { revertError } : {}),
      ...(revertSkipped !== undefined ? { revertSkipped } : {}),
    },
  };
}

export interface DraftJobParams {
  readonly cases: readonly string[];
  readonly maxAssertions?: number | undefined;
  readonly from?: string | undefined;
  readonly judge?: boolean | string | undefined;
}

export async function runDraftJob(base: RunBase, p: DraftJobParams): Promise<JobResult> {
  const judge = judgeFrom(p.judge, base.config, base.assets, base.agent);
  const report = await draftCases({
    config: base.config,
    assets: base.assets,
    cases: p.cases,
    ...(base.agent !== undefined ? { agent: base.agent } : {}),
    ...(p.maxAssertions !== undefined ? { maxAssertions: p.maxAssertions } : {}),
    ...(p.from !== undefined ? { from: p.from } : {}),
    ...(base.client !== undefined ? { client: base.client } : {}),
    ...(base.signal !== undefined ? { signal: base.signal } : {}),
    ...guardTuning(base, judge),
  });
  const verified = report.outcomes.filter((o) => o.status === 'verified').length;
  return {
    ok: verified > 0,
    summary: {
      from: report.from,
      target: report.target,
      outcomes: report.outcomes.map((o) => ({
        case: o.case,
        status: o.status,
        note: o.note,
      })),
      verified,
      costUsd: report.cost.usd ?? null,
      costKnown: report.cost.known,
    },
  };
}

/**
 * 基准跑分任务：多臂同台跑同一套用例，scorecard 落 `.workspace/benchmarks/`。
 * `ok` = 至少一臂跑成了（个别臂失败在 results 里各带原因，不拖垮整张榜）。
 */
export async function runBenchmarkJob(base: RunBase, p: BenchParams): Promise<JobResult> {
  const runId = `bench-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const run = await runBenchmark({
    config: base.config,
    assets: base.assets,
    params: p,
    requestedBy: base.requestedBy ?? 'web',
    runId,
    ...(base.jobId !== undefined ? { jobId: base.jobId } : {}),
    ...(base.client !== undefined ? { client: base.client } : {}),
    ...(base.signal !== undefined ? { signal: base.signal } : {}),
    ...(base.onProgress !== undefined ? { onProgress: base.onProgress } : {}),
  });
  const ok = run.results.some((r) => r.status === 'ok');
  return {
    ok,
    summary: {
      runId: run.id,
      status: run.status,
      cases: run.cases.length,
      arms: run.arms.length,
      ...(run.bestArm !== undefined ? { bestArm: run.bestArm } : {}),
      ...(run.error !== undefined ? { error: run.error } : {}),
      results: run.results.map((r) => ({
        id: r.id,
        label: r.label,
        model: r.model,
        agent: r.agent,
        status: r.status,
        passRate: r.passRate,
        passed: r.passed,
        total: r.total,
        costUsd: r.costUsd,
        costKnown: r.costKnown,
        tokens: r.tokens,
        ...(r.p95Ms !== undefined ? { p95Ms: r.p95Ms } : {}),
        ...(r.error !== undefined ? { error: r.error } : {}),
      })),
    },
  };
}

export interface DatasetJobParams extends DatasetRunParams {
  readonly name: string;
}

/**
 * 数据集采集任务：按行跑 agent 收集输出，落 `.workspace/datasets/<name>/runs/`。
 * `ok` = 整次采集完成（至少一行正常收尾）；回答对不对由人工标注另判。
 */
export async function runDatasetJob(base: RunBase, p: DatasetJobParams): Promise<JobResult> {
  const runId = `ds-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const { name, ...params } = p;
  const run = await runDataset({
    config: base.config,
    assets: base.assets,
    name,
    params,
    requestedBy: base.requestedBy ?? 'web',
    runId,
    ...(base.jobId !== undefined ? { jobId: base.jobId } : {}),
    ...(base.agent !== undefined ? { agent: base.agent } : {}),
    ...(base.client !== undefined ? { client: base.client } : {}),
    ...(base.signal !== undefined ? { signal: base.signal } : {}),
    ...(base.onProgress !== undefined ? { onProgress: base.onProgress } : {}),
  });
  const okRows = run.rows.filter((r) => r.status === 'ok').length;
  const costKnown = run.rows.every((r) => r.costKnown);
  const costUsd = run.rows.reduce((n, r) => n + (r.costUsd ?? 0), 0);
  return {
    ok: run.status === 'done',
    summary: {
      runId: run.id,
      dataset: run.dataset,
      status: run.status,
      stopReason: run.stopReason ?? 'completed',
      planned: run.rowKeys.length,
      rows: run.rows.length,
      ok: okRows,
      failed: run.rows.filter((r) => r.status === 'failed').length,
      cancelled: run.rows.filter((r) => r.status === 'cancelled').length,
      tokens: run.rows.reduce((n, r) => n + r.tokens, 0),
      costUsd: costKnown ? costUsd : null,
      costKnown,
      ...(run.error !== undefined ? { error: run.error } : {}),
    },
  };
}
