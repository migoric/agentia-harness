/**
 * 数据集采集运行：按数据集的行逐条执行 agent，把每行输出落成 `DatasetRun`。
 *
 * 四个刻意的设计：
 * 1. **一条行一次独立运行**（每行现造 Runner）：工具桩世界挂在 Runner 上，共享实例在
 *    `concurrency > 1` 时会互相 reset 世界；现造的装配代价只是纯内存操作。
 * 2. **行级失败不拖垮整次采集**：抛错 / 超时 / 收尾异常记成 `failed` 并带原因，其余行
 *    继续跑；全部行都没跑成才把整次运行判 `failed`。
 * 3. **采集跑成 ≠ 答对**：`status: ok` 只表示 agent 正常收尾；回答对不对由人工标注
 *    （pass/fail）判定 —— 采集器不做断言，否则它就成了第二套判据。
 * 4. **每跑完一行整份原子重写 run 文件**：页面能在进行中看到逐行输出，取消/重启后
 *    已采集的行不会丢。
 */
import { type ModelClient, mapWithConcurrency } from '@migor/agentia';
import type { AssetSet } from '../../assets/types.js';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { createRunner } from '../../run/runner.js';
import { type Dataset, datasetsDirOf, loadDataset, renderDatasetTask } from '../case/dataset.js';
import type { VariantRow } from '../case/variants.js';
import { isBrokenStopReason } from '../run/broken.js';
import { writeDatasetRun } from './store.js';
import type { DatasetRowResult, DatasetRun, DatasetRunParams, DatasetStopReason } from './types.js';

export interface PreparedDatasetRun {
  readonly dataset: Dataset;
  readonly rows: readonly VariantRow[];
}

/**
 * 采集前置校验（不花钱的那一半）：数据集可读、`only` 至少命中一行。
 * CLI 在检查凭据**之前**调用它 —— 数据集写错不该被报成「缺 API key」。
 */
export function prepareDatasetRun(
  datasetsDir: string,
  name: string,
  params: DatasetRunParams,
): PreparedDatasetRun {
  const dataset = loadDataset(datasetsDir, name);
  const only = params.only;
  const rows = only === undefined ? dataset.rows : dataset.rows.filter((r) => only.includes(r.key));
  if (rows.length === 0) {
    throw new HarnessError(
      'eval.invalid',
      `only 没有匹配到数据集 "${name}" 的任何行（行有：${dataset.rows.map((r) => r.key).join(', ')}）`,
    );
  }
  return { dataset, rows };
}

export interface RunDatasetOptions {
  readonly config: HarnessConfig;
  readonly assets: AssetSet;
  readonly name: string;
  readonly params: DatasetRunParams;
  readonly requestedBy: string;
  readonly runId: string;
  readonly jobId?: string | undefined;
  readonly agent?: string | undefined;
  readonly client?: ModelClient | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onProgress?: ((message: string) => void) | undefined;
  /** 缺省 `<evalsDir>/datasets`；CLI / 测试可传自定义位置 */
  readonly datasetsDir?: string | undefined;
  readonly prepared?: PreparedDatasetRun | undefined;
}

const TIMEOUT = 'timeout';

interface AttemptOutcome {
  readonly result: DatasetRowResult;
  /** 只有「抛错 / 收尾 error」才值得重试；超时与取消不重试 */
  readonly retryable: boolean;
}

export async function runDataset(opts: RunDatasetOptions): Promise<DatasetRun> {
  const { config, assets, params } = opts;
  const datasetsDir = opts.datasetsDir ?? datasetsDirOf(config.evalsDir);
  const prepared = opts.prepared ?? prepareDatasetRun(datasetsDir, opts.name, params);
  const { dataset, rows } = prepared;
  const rowKeys = rows.map((r) => r.key);
  let run: DatasetRun = {
    id: opts.runId,
    dataset: dataset.name,
    createdAt: new Date().toISOString(),
    requestedBy: opts.requestedBy,
    status: 'running',
    ...(opts.jobId !== undefined ? { jobId: opts.jobId } : {}),
    params,
    datasetFingerprint: dataset.fingerprint,
    assetFingerprint: assets.fingerprint,
    rowKeys,
    rows: [],
  };
  writeDatasetRun(config, run);

  const results = new Map<string, DatasetRowResult>();
  const writeProgress = (): void => {
    const ordered = rowKeys
      .map((key) => results.get(key))
      .filter((r): r is DatasetRowResult => r !== undefined);
    run = { ...run, rows: ordered };
    writeDatasetRun(config, run);
  };
  const aborted = (): boolean => opts.signal?.aborted === true;
  const limit = Math.max(1, params.concurrency ?? 1);
  let started = 0;

  try {
    await mapWithConcurrency(rows, limit, async (row) => {
      started++;
      opts.onProgress?.(`采集 ${started}/${rows.length}：${row.key}`);
      const task = renderDatasetTask(dataset, row);
      if (aborted()) {
        results.set(row.key, cancelledRow(row.key, task, '已取消，这一行没跑'));
        writeProgress();
        return;
      }
      let last: AttemptOutcome | undefined;
      for (let i = 0; i <= (params.retries ?? 0); i++) {
        last = await runRowOnce(opts, row, task);
        if (!last.retryable || aborted()) break;
      }
      if (last !== undefined) results.set(row.key, last.result);
      writeProgress();
      opts.onProgress?.(`完成 ${row.key}（${last?.result.status ?? 'failed'}）`);
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    run = {
      ...run,
      finishedAt: new Date().toISOString(),
      status: 'failed',
      stopReason: 'error',
      error: message,
      rows: rowKeys
        .map((key) => results.get(key))
        .filter((r): r is DatasetRowResult => r !== undefined),
    };
    writeDatasetRun(config, run);
    throw e;
  }

  const all = rowKeys
    .map((key) => results.get(key))
    .filter((r): r is DatasetRowResult => r !== undefined);
  const anyOk = all.some((r) => r.status === 'ok');
  const cancelled = aborted();
  const status: DatasetRun['status'] = cancelled ? 'cancelled' : anyOk ? 'done' : 'failed';
  const stopReason: DatasetStopReason =
    status === 'cancelled' ? 'cancelled' : status === 'failed' ? 'error' : 'completed';
  const firstError = all.find((r) => r.error !== undefined)?.error;
  run = {
    ...run,
    finishedAt: new Date().toISOString(),
    status,
    stopReason,
    rows: all,
    ...(status === 'failed' ? { error: firstError ?? '所有行都没有跑成' } : {}),
  };
  writeDatasetRun(config, run);
  return run;
}

function cancelledRow(key: string, task: string, error?: string): DatasetRowResult {
  return {
    key,
    task,
    status: 'cancelled',
    ok: false,
    stopReason: 'cancelled',
    output: '',
    tokens: 0,
    costUsd: 0,
    costKnown: true,
    durationMs: 0,
    iterations: 0,
    ...(error !== undefined ? { error } : {}),
  };
}

async function runRowOnce(
  opts: RunDatasetOptions,
  row: VariantRow,
  task: string,
): Promise<AttemptOutcome> {
  const { config, assets, params } = opts;
  const ctrl = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (params.timeoutMs !== undefined) {
    timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, params.timeoutMs);
  }
  const onParentAbort = (): void => ctrl.abort();
  opts.signal?.addEventListener('abort', onParentAbort, { once: true });
  const started = Date.now();
  try {
    const runner = createRunner(config, assets, opts.agent, true);
    const outcome = await runner.run(task, {
      ...(opts.client !== undefined ? { client: opts.client } : {}),
      signal: ctrl.signal,
    });
    const durationMs = Date.now() - started;
    const traceId = outcome.trace.traceId;
    const base = {
      key: row.key,
      task,
      ok: outcome.ok,
      stopReason: outcome.stopReason,
      output: outcome.text,
      ...(typeof traceId === 'string' && traceId !== '' ? { traceId } : {}),
      tokens: outcome.tokens,
      ...(outcome.costUsd !== undefined ? { costUsd: outcome.costUsd } : {}),
      costKnown: outcome.costUsd !== undefined,
      durationMs,
      iterations: outcome.iterations,
    };
    if (opts.signal?.aborted === true) {
      return {
        result: {
          ...base,
          status: 'cancelled',
          ok: false,
          error: '取消时中断（已产生的读数保留）',
        },
        retryable: false,
      };
    }
    if (timedOut) {
      return {
        result: {
          ...base,
          status: 'failed',
          ok: false,
          stopReason: TIMEOUT,
          error: `超时（${params.timeoutMs ?? '?'}ms）`,
        },
        retryable: false,
      };
    }
    const broken = isBrokenStopReason(outcome.stopReason);
    return {
      result: {
        ...base,
        status: broken ? 'failed' : 'ok',
        ...(broken ? { error: outcome.error?.message ?? `收尾异常（${outcome.stopReason}）` } : {}),
      },
      retryable: broken,
    };
  } catch (e) {
    const durationMs = Date.now() - started;
    const message = e instanceof Error ? e.message : String(e);
    if (opts.signal?.aborted === true) {
      return { result: cancelledRow(row.key, task, `取消时中断：${message}`), retryable: false };
    }
    if (timedOut) {
      return {
        result: {
          key: row.key,
          task,
          status: 'failed',
          ok: false,
          stopReason: TIMEOUT,
          output: '',
          tokens: 0,
          costKnown: false,
          durationMs,
          iterations: 0,
          error: `超时（${params.timeoutMs ?? '?'}ms）`,
        },
        retryable: false,
      };
    }
    return {
      result: {
        key: row.key,
        task,
        status: 'failed',
        ok: false,
        stopReason: 'threw',
        output: '',
        tokens: 0,
        costKnown: false,
        durationMs,
        iterations: 0,
        error: message,
      },
      retryable: true,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onParentAbort);
  }
}
