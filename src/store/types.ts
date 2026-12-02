import { createHash } from 'node:crypto';
import type { HarnessConfig } from '../config/index.js';

/**
 * 读数层的**公共形状**。
 *
 * 为什么要定义一套新的接口，而不是让看板继续直接调 `listReports()`：
 *
 * 看板现在有两个后端（文件、Postgres），而它们的产物形状不同 —— 文件里 `at` 是毫秒数、
 * 库里是 `timestamptz`；文件按目录扫描、库里按 `limit/offset` 分页。如果两套实现各自
 * 直接喂给页面，页面里就会长出 `if (backend === 'db')` 这种分支，而分支的每一半都
 * 只在一种部署下被验证过。所以：**后端差异全部收在这层，页面只看这一套形状**。
 *
 * 字段刻意与文件时代的 JSON 同名（`passRate`、`costKnown`、`finishedAt`），这样
 * 文件适配器几乎是逐字段搬运，不需要一张对照表 —— 对照表是漂移的温床。
 */

/** 这条读数从哪儿来。看板要在页脚说清"你现在看的是库还是盘" */
export type Source = 'postgres' | 'file';

export interface RunSummary {
  readonly name: string;
  /** 评测结束时刻；老报告没写 `finishedAt` 时用文件 mtime。库里可能是 null（回填不到） */
  readonly finishedAt: string | null;
  readonly total: number;
  readonly passed: number;
  readonly passRate: number;
  readonly tokens: number;
  /** `null` = 不知道（模型没定价 / 端点没报计量）。**不是 0 元** */
  readonly costUsd: number | null;
  readonly costKnown: boolean;
  readonly routeAccuracy?: number | undefined;
  readonly routeCases?: number | undefined;
  readonly agent?: string | undefined;
  readonly model?: string | undefined;
  readonly schemaVersion: number;
  readonly assetsFingerprint?: string | undefined;
  readonly durationMs?: number | undefined;
  readonly source: Source;
}

export interface RunCase {
  readonly name: string;
  readonly passed: boolean;
  readonly tokens: number;
  readonly iterations: number;
  readonly durationMs?: number | undefined;
  readonly stopReason?: string | undefined;
  readonly routedTo?: string | undefined;
  /** 任务原文（首轮）。多轮用例只看得到第一轮 —— 报告里也只有这一份 */
  readonly task?: string | undefined;
  readonly excerpt?: string | undefined;
  readonly traceId?: string | undefined;
  readonly toolCalls?: number | undefined;
  readonly peakContextTokens?: number | undefined;
  readonly compactions?: number | undefined;
  /** 断言失败原文（可能多条）。看板只展示，不解释 —— 解释权在 eval 文件里 */
  readonly failures?: readonly string[] | undefined;
  /** 采样次数与其中通过次数（`--repeat`）。缺席 = 老报告，不知道 */
  readonly samples?: number | undefined;
  readonly passedSamples?: number | undefined;
  /** 本次调用过的技能（归因用） */
  readonly skills?: readonly string[] | undefined;
}

export interface RunDetail extends RunSummary {
  readonly cases: readonly RunCase[];
  /** 原始报告。`null` = 原件不在了（只留了摘要）—— 此时页面要说"原件已不在"，不能渲染空页 */
  readonly raw: unknown | null;
  readonly rawPath?: string | undefined;
}

export interface InvalidReport {
  readonly name: string;
  readonly reason: string;
}

export interface RunPage {
  readonly total: number;
  readonly items: readonly RunSummary[];
  /** 读不动的文件（文件后端专有）；库里恒为空数组 */
  readonly invalid: readonly InvalidReport[];
}

export interface TrendPoint {
  readonly name: string;
  readonly finishedAt: string | null;
  readonly passRate: number;
  readonly passed: number;
  readonly total: number;
  readonly tokens: number;
  readonly costUsd: number | null;
}

export interface CycleSummary {
  readonly cycleId: string;
  readonly at: string | null;
  readonly dryRun: boolean;
  readonly verified: number;
  readonly accepted: number;
  readonly acceptedIds: readonly string[];
  readonly targets: readonly string[];
  readonly tokens?: number | null;
  readonly costUsd?: number | null;
  readonly shrink?: boolean | undefined;
  readonly source: Source;
}

export interface CaseCount {
  readonly passed: number;
  readonly total: number;
}

export interface VerifiedRow {
  readonly proposalId: string;
  readonly target?: string | undefined;
  readonly prediction?: string | undefined;
  readonly baseline?: CaseCount | null;
  readonly after?: CaseCount | null;
  readonly adopted: boolean;
  /** 被门拦下的原因原文。采纳的那条是空的 —— 不编一个"通过"的理由 */
  readonly gateReason?: string | undefined;
  readonly patch?: unknown;
}

export interface CycleDetail extends CycleSummary {
  readonly verifiedDetail: readonly VerifiedRow[];
  readonly raw: unknown | null;
  readonly rawPath?: string | undefined;
}

export interface JournalEntryView {
  /** 落盘顺序（0 起）。只用于"第几条"，不用于身份 */
  readonly seq: number;
  /** 毫秒时间戳（文件里就是这个口径，保持原样免得前端两套解析） */
  readonly at: number;
  readonly proposalId: string;
  readonly kind: 'asset' | 'code';
  readonly status: 'accepted' | 'rejected';
  readonly target: string;
  readonly reason: string;
  readonly prediction?: string | undefined;
  readonly ablated: boolean;
  readonly reverted: boolean;
  readonly assetsBefore?: string | undefined;
  readonly assetsAfter?: string | undefined;
  readonly before?: string | undefined;
  readonly after?: string | undefined;
  /** 原始记录（settings / code / manifest 都在这里）。页面按需展开，不铺平 */
  readonly payload?: unknown;
  readonly source: Source;
}

export interface JournalPage {
  readonly total: number;
  readonly accepted: number;
  readonly rejected: number;
  readonly entries: readonly JournalEntryView[];
}

export interface SpendWindow {
  readonly startedAt: string;
  readonly usd: number;
  readonly tokens: number;
  readonly runs: number;
}

export interface StoreStats {
  readonly backend: Source;
  readonly runs: number;
  readonly cycles: number;
  readonly journal: number;
  /** 生效中的采纳条数（账本视图的口径） */
  readonly liveAccepted: number;
  /** 读数库的 schema 版本；文件后端恒为 `null` */
  readonly schemaVersion: number | null;
  /** 库大小（`pg_total_relation_size` 汇总）；文件后端是工作区占用 */
  readonly bytes: number | null;
  readonly spend: SpendWindow | null;
}

/** 列表查询。所有字段都可选 —— 缺省 = 不筛、按时间倒序、取默认页大小 */
export interface RunQuery {
  readonly q?: string | undefined;
  readonly onlyFailed?: boolean | undefined;
  readonly since?: string | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}

export interface JournalQuery {
  readonly q?: string | undefined;
  readonly kind?: 'asset' | 'code' | undefined;
  readonly status?: 'accepted' | 'rejected' | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}

/**
 * 读接口。两个后端都实现它，页面/路由只认它。
 *
 * 刻意**不含写方法**：写工作区仍然只在 CLI 与常驻 worker 里（D9）。库里写入只发生在
 * `harness db sync` 与 eval/RSI 的落盘路径上，两者都不在这个接口背后。
 */
export interface ReadStore {
  readonly backend: Source;
  runs(q: RunQuery): Promise<RunPage>;
  run(name: string): Promise<RunDetail | null>;
  trend(limit: number): Promise<readonly TrendPoint[]>;
  cycles(limit: number): Promise<readonly CycleSummary[]>;
  cycle(id: string): Promise<CycleDetail | null>;
  journal(q: JournalQuery): Promise<JournalPage>;
  spend(): Promise<SpendWindow | null>;
  stats(): Promise<StoreStats>;
}

/** 分页上限：一次最多 500 条，超了按 500 取（不做"你要 10 万条就给你 10 万条"） */
export const MAX_LIMIT = 500;

export function clampLimit(n: number | undefined, def = 50): number {
  const v = Number.isFinite(n) ? Math.trunc(n as number) : def;
  return Math.min(Math.max(v, 1), MAX_LIMIT);
}

export function clampOffset(n: number | undefined): number {
  const v = Number.isFinite(n) ? Math.trunc(n as number) : 0;
  return Math.max(v, 0);
}

/**
 * 内容指纹：回填的幂等键。
 *
 * 键是**规范化后的 JSON**（键排序）而不是原始字节 —— 报告被 prettier 重排过一次
 * 不该算新版本，而内容变了必须算。
 */
export function contentHash(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

/** 工作区标识：一个 PG 可以装多个项目。缺省按目录名，配置可覆盖 */
export function workspaceKey(config: Pick<HarnessConfig, 'appName' | 'root'>): string {
  return config.appName === 'harness' ? sanitizeKey(config.root) : sanitizeKey(config.appName);
}

function sanitizeKey(s: string): string {
  const base = s.split('/').filter(Boolean).pop() ?? 'default';
  return (
    base
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '-')
      .slice(0, 63) || 'default'
  );
}
