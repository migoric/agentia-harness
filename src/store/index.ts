import { existsSync, readdirSync } from 'node:fs';
import type { PgClient } from '@migor/agentia-pg';
import type { AssetSet } from '../assets/types.js';
import type { HarnessConfig } from '../config/index.js';
import { describeWorker } from '../rsi/record/worker-lock.js';
import { openPool, resolveDbUrl, storeWorkspace } from './connect.js';
import { FileStore } from './fs.js';
import { PgStore } from './pg.js';
import type { ReadStore } from './types.js';

export { migrate, openClient, openPool, resolveDbUrl, storeWorkspace } from './connect.js';
export { FileStore } from './fs.js';
export { type SyncReport, syncWorkspace } from './ingest.js';
export { PgStore } from './pg.js';
export type {
  CycleDetail,
  CycleSummary,
  JournalEntryView,
  JournalPage,
  ReadStore,
  RunCase,
  RunDetail,
  RunPage,
  RunSummary,
  SpendWindow,
  StoreStats,
  TrendPoint,
} from './types.js';

/**
 * 选后端。
 *
 * 这个函数是"要不要库"的**唯一**判断点：配了 `store.urlEnv`（或 `DATABASE_URL`）
 * 就用库，否则用盘。不存在"库连不上就退回文件"——那会造出一个**看起来正常、
 * 实际空着**的看板（连不上库时文件目录通常也是空的，因为数据在库里）。连不上就
 * 响亮失败：容器会重启、编排会告警，比一块空面板好。
 */
export async function openReadStore(config: HarnessConfig): Promise<{
  store: ReadStore;
  close(): Promise<void>;
  readonly url: string | undefined;
}> {
  const url = resolveDbUrl(config);
  if (url === undefined) {
    return { store: new FileStore(config), close: async () => undefined, url: undefined };
  }
  const pool = await openPool(url);
  return {
    store: new PgStore(pool.client, storeWorkspace(config)),
    close: pool.close,
    url,
  };
}

export interface OverviewAssets {
  /** 进程启动时装配的那一版 */
  readonly running: string;
  /** 现读磁盘；`null` = 读不动 */
  readonly onDisk: string | null;
  readonly drift: boolean | null;
}

/**
 * 概览页的数据装配。
 *
 * 为什么在服务端合成而不是让页面打三个接口：概览的每一块都要回答"**此刻**怎么样"，
 * 三个接口三次采样会给出互相矛盾的快照（"在跑" + "上一次还是 10 分钟前"）。
 * 这里一次取齐，页面只渲染。
 */
export async function buildOverview(
  store: ReadStore,
  config: HarnessConfig,
  assets: OverviewAssets,
): Promise<Record<string, unknown>> {
  const [stats, runs, cycles] = await Promise.all([
    store.stats(),
    store.runs({ limit: 1 }),
    store.cycles(1),
  ]);
  return {
    workspace: {
      key: storeWorkspace(config),
      root: config.root,
      workspaceDir: config.workspaceDir,
      appName: config.appName,
      backend: store.backend,
      schemaVersion: stats.schemaVersion,
    },
    assets: {
      running: assets.running,
      onDisk: assets.onDisk,
      drift: assets.drift,
    },
    counts: {
      evals: countMarkdown(config.evalsDir),
      reports: stats.runs,
      cycles: stats.cycles,
      journalEntries: stats.journal,
      liveAccepted: stats.liveAccepted,
    },
    lastRun: runs.items[0] ?? null,
    lastCycle: cycles[0] ?? null,
    spend: stats.spend ?? null,
    bytes: stats.bytes,
    worker: describeWorker(config),
    at: new Date().toISOString(),
  };
}

function countMarkdown(dir: string): number {
  try {
    if (!existsSync(dir)) return 0;
    return readdirSync(dir).filter((n) => n.endsWith('.md')).length;
  } catch {
    return 0;
  }
}

/** CLI 与测试用：拿到一个连好的库 + 关掉它 */
export async function withClient<T>(url: string, fn: (client: PgClient) => Promise<T>): Promise<T> {
  const { openClient } = await import('./connect.js');
  const c = await openClient(url);
  try {
    return await fn(c.client);
  } finally {
    await c.close();
  }
}

export type { AssetSet };
