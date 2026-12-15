/**
 * 多臂跑分的编排：同一套冻结用例，逐臂调 `runSuite`，产出一份 `BenchRun`。
 *
 * 纪律与 `eval` 同源：判定口径全部复用 `runSuite`（不另写一套断言/报告），
 * 每臂的报告落 `.workspace/reports/bench--<runId>--<armId>.json`（可点进标准报告页），
 * 每跑完一臂就整份原子写 `.workspace/benchmarks/<runId>.json`（页面能看到进行中的
 * 中间态）。臂与臂**串行**：并发会让成本与延迟读数互相污染，而跑分榜比的就是它们。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ModelClient } from '@migor/agentia';
import type { AssetSet } from '../../assets/types.js';
import { type HarnessConfig, reportsDir } from '../../config/index.js';
import { describeError, HarnessError } from '../../errors.js';
import { loadEvalCases } from '../case/load.js';
import { assertCasesExist, pickTuning, runSuite } from '../run/run.js';
import { caseSetFingerprint } from '../types.js';
import { buildArms } from './params.js';
import { bestArmOf, emptyArm, summarizeArm } from './score.js';
import { benchReportName, writeBenchRun } from './store.js';
import type {
  BenchArmResult,
  BenchParams,
  BenchRun,
  BenchStatus,
  BenchStopReason,
} from './types.js';

export interface RunBenchmarkOptions {
  readonly config: HarnessConfig;
  readonly assets: AssetSet;
  readonly params: BenchParams;
  readonly requestedBy: string;
  readonly runId: string;
  readonly jobId?: string | undefined;
  readonly client?: ModelClient | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onProgress?: ((message: string) => void) | undefined;
  /** 调用方已用 `prepareBench` 做过前置校验时的结果（避免重复读用例） */
  readonly prepared?: PreparedBench | undefined;
}

export interface PreparedBench {
  readonly cases: ReturnType<typeof loadEvalCases>;
  readonly arms: ReturnType<typeof buildArms>;
}

/**
 * 跑分前置校验 + 组装（不花钱的那一半）：用例存在性 / `only` 收窄 / 多 agent 工程
 * 必须给轴 / arm 笛卡尔积。CLI 在检查凭据**之前**调用它，这样「没给 agents」这类
 * 工程配置错不会被误报成「缺 API key」。
 */
export function prepareBench(
  config: HarnessConfig,
  assets: AssetSet,
  params: BenchParams,
): PreparedBench {
  assertCasesExist(config, params.only);
  const all = loadEvalCases(config.evalsDir);
  const cases =
    params.only === undefined ? all : all.filter((c) => params.only?.includes(c.name) ?? false);
  // 多 agent 工程不给轴 = 每臂都会因「必须用 --agent 指定其中一个」失败；提前说清更省一轮钱
  const namedAgents = params.agents ?? (params.agent !== undefined ? [params.agent] : undefined);
  if (namedAgents === undefined && assets.agents.length > 1) {
    const names = assets.agents
      .map((a) => a.name)
      .sort()
      .join(', ');
    throw new HarnessError(
      'config.invalid',
      `工程有 ${assets.agents.length} 个 agent（${names}）：跑分要用 agents 指定同台的 agent（或 agent 指定单个）`,
    );
  }
  const arms = buildArms(params, {
    model: config.model ?? assets.agents[0]?.model ?? 'default',
    agent: defaultAgentName(assets, params),
  });
  return { cases, arms };
}

function defaultAgentName(assets: AssetSet, params: BenchParams): string {
  return params.agent ?? params.agents?.[0] ?? assets.agents[0]?.name ?? 'main';
}

function writeArmReport(config: HarnessConfig, name: string, report: unknown): void {
  const file = join(reportsDir(config), name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}

export async function runBenchmark(opts: RunBenchmarkOptions): Promise<BenchRun> {
  const { config, assets, params, signal } = opts;
  const { cases, arms } = opts.prepared ?? prepareBench(config, assets, params);
  let run: BenchRun = {
    id: opts.runId,
    createdAt: new Date().toISOString(),
    requestedBy: opts.requestedBy,
    status: 'running',
    ...(opts.jobId !== undefined ? { jobId: opts.jobId } : {}),
    params,
    caseFingerprint: caseSetFingerprint(cases),
    assetFingerprint: assets.fingerprint,
    cases: cases.map((c) => c.name),
    arms,
    results: [],
  };
  writeBenchRun(config, run);
  const results: BenchArmResult[] = [];
  const aborted = (): boolean => signal?.aborted === true;

  for (let i = 0; i < arms.length; i++) {
    const arm = arms[i];
    if (arm === undefined) continue;
    if (aborted()) {
      results.push(emptyArm(arm, 'cancelled', '已取消，这个 arm 没跑'));
      continue;
    }
    opts.onProgress?.(`跑分 ${i + 1}/${arms.length}：${arm.label}`);
    const armConfig = arm.model !== undefined ? { ...config, model: arm.model } : config;
    const tuning = pickTuning({
      ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
      ...(params.concurrency !== undefined ? { concurrency: params.concurrency } : {}),
      ...(params.retries !== undefined ? { retries: params.retries } : {}),
      ...(params.repeat !== undefined ? { repeat: params.repeat } : {}),
      ...(params.judge !== undefined ? { judge: { model: params.judge } } : {}),
    });
    let result: BenchArmResult;
    try {
      const report = await runSuite({
        config: armConfig,
        assets,
        ...(arm.agent !== undefined ? { agent: arm.agent } : {}),
        ...(params.only !== undefined ? { only: params.only } : {}),
        ...tuning,
        ...(opts.client !== undefined ? { client: opts.client } : {}),
        ...(signal !== undefined ? { signal } : {}),
      });
      if (aborted()) {
        result = emptyArm(arm, 'cancelled', '取消时中断（这一臂的结果不完整）');
      } else {
        const name = benchReportName(run.id, arm.id);
        writeArmReport(config, name, report);
        result = summarizeArm(arm, report, name);
      }
    } catch (e) {
      result = aborted()
        ? emptyArm(arm, 'cancelled', '取消时中断')
        : emptyArm(arm, 'failed', describeError(e));
    }
    results.push(result);
    run = { ...run, results: [...results] };
    writeBenchRun(config, run);
  }

  const anyOk = results.some((r) => r.status === 'ok');
  const status: BenchStatus = aborted() ? 'cancelled' : anyOk ? 'done' : 'failed';
  const stopReason: BenchStopReason =
    status === 'cancelled' ? 'cancelled' : status === 'failed' ? 'error' : 'completed';
  const firstError = results.find((r) => r.status === 'failed')?.error;
  const bestArm = bestArmOf(results);
  run = {
    ...run,
    finishedAt: new Date().toISOString(),
    status,
    stopReason,
    results: [...results],
    ...(bestArm !== undefined ? { bestArm } : {}),
    ...(status === 'failed' ? { error: firstError ?? '所有 arm 都没有跑成' } : {}),
  };
  writeBenchRun(config, run);
  return run;
}
