/**
 * 只读 API 的响应形状（与 `src/store/types.ts` 同一份词汇）。
 *
 * 这里只声明看板真正读到的字段：服务端「形状只增不改」，多出来的字段不关心，
 * 但每个页面用到的都必须有名字，否则页面里会长出 `as any`。
 */

export interface WorkspaceInfo {
  readonly key: string;
  readonly root: string;
  readonly workspaceDir: string;
  readonly appName: string | number | null;
  readonly backend: 'file' | 'postgres';
  readonly schemaVersion: number | null;
}

export interface AssetInfo {
  readonly running: string;
  readonly onDisk: string | null;
  readonly drift: boolean | null;
}

export interface SpendWindow {
  readonly startedAt: string;
  readonly usd: number;
  readonly tokens: number;
  readonly runs: number;
}

export interface WorkerInfo {
  readonly running?: boolean;
  readonly reason?: string;
  readonly lock?: { readonly pid?: number; readonly rounds?: number } | null;
}

export interface QueueInfo {
  readonly queued: number;
  readonly maxQueue: number;
  readonly running: boolean;
  readonly uptimeMs: number;
}

export interface RunSummary {
  readonly name: string;
  readonly mtime?: string;
  readonly finishedAt: string | null;
  readonly total: number;
  readonly passed: number;
  readonly passRate: number;
  readonly tokens: number;
  readonly costUsd: number | null;
  readonly costKnown: boolean;
  readonly routeAccuracy?: number;
  readonly routeCases?: number;
  readonly agent?: string;
  readonly model?: string;
  readonly schemaVersion: number;
  readonly assetsFingerprint?: string;
}

export interface RawEffect {
  readonly path: string;
  readonly expected?: unknown;
  readonly actual?: unknown;
}

export interface RawJudge {
  readonly yes: number;
  readonly total: number;
  readonly gate?: boolean;
  readonly error?: string;
  readonly misses?: readonly string[];
}

export interface RawCase {
  readonly name: string;
  readonly effects?: readonly RawEffect[];
  readonly memoryKeys?: readonly string[];
  readonly judge?: RawJudge;
}

export interface RawSlice {
  readonly tag: string;
  readonly passed: number;
  readonly total: number;
  readonly passRate: number;
}

export interface RawReport {
  readonly slices?: readonly RawSlice[];
  readonly cases?: readonly RawCase[];
}

export interface RunCase {
  readonly name: string;
  readonly passed: boolean;
  readonly tokens: number;
  readonly iterations: number;
  readonly durationMs?: number;
  readonly stopReason?: string;
  readonly routedTo?: string;
  readonly task?: string;
  readonly excerpt?: string;
  readonly traceId?: string;
  readonly toolCalls?: number;
  readonly peakContextTokens?: number;
  readonly compactions?: number;
  readonly failures?: readonly string[];
  readonly samples?: number;
  readonly passedSamples?: number;
}

export interface RunDetail extends RunSummary {
  readonly cases: readonly RunCase[];
}

export interface RunDetailResponse {
  readonly name: string;
  readonly raw: RawReport | null;
  readonly run: RunDetail;
  readonly rawAvailable: boolean;
}

export interface ReportListResponse {
  readonly total: number;
  readonly reports: readonly RunSummary[];
  readonly invalid: readonly { readonly name: string; readonly reason: string }[];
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

export interface CaseAuditInfo {
  readonly total: number;
  readonly hard: number;
  readonly hardRate: number;
  readonly verdict: string;
  readonly counts: Readonly<Record<string, number>>;
  readonly weak: readonly { readonly name: string; readonly strength: string }[];
}

export interface Overview {
  /** 判据强度盘点（`rsi case audit`）；后端读不动时缺席或为 null */
  readonly caseAudit?: CaseAuditInfo | null;
  readonly workspace: WorkspaceInfo;
  readonly assets: AssetInfo;
  readonly counts: {
    readonly evals: number;
    readonly reports: number;
    readonly cycles: number;
    readonly journalEntries: number;
    readonly liveAccepted: number;
  };
  readonly lastRun: RunSummary | null;
  readonly lastCycle: CycleSummary | null;
  readonly spend: SpendWindow | null;
  readonly bytes: number | null;
  readonly worker: WorkerInfo | null;
  readonly queue: QueueInfo | null;
}

export interface CycleSummary {
  readonly cycleId: string;
  readonly at: string | null;
  readonly dryRun: boolean;
  readonly schemaVersion?: number;
  readonly verified: number;
  readonly accepted: number;
  readonly acceptedIds: readonly string[];
  readonly targets: readonly string[];
  readonly tokens?: number | null;
  readonly costUsd?: number | null;
  readonly shrink?: boolean;
}

export interface CaseCount {
  readonly passed: number;
  readonly total: number;
}

export interface VerifiedRow {
  readonly proposalId: string;
  readonly target?: string;
  readonly prediction?: string;
  readonly baseline?: CaseCount | null;
  readonly after?: CaseCount | null;
  readonly adopted: boolean;
  readonly gateReason?: string;
  readonly patch?: { readonly before?: string | null; readonly after?: string | null } | null;
}

export interface CycleDetail extends CycleSummary {
  readonly verifiedDetail?: readonly VerifiedRow[];
  readonly schema?: number;
}

export interface JournalEntry {
  readonly seq: number;
  readonly at: number;
  readonly proposalId: string;
  readonly kind: 'asset' | 'code';
  readonly status: 'accepted' | 'rejected';
  readonly target: string;
  readonly reason: string;
  readonly prediction?: string;
  readonly ablated: boolean;
  readonly reverted: boolean;
  readonly assetsBefore?: string;
  readonly assetsAfter?: string;
  readonly before?: string;
  readonly after?: string;
}

export interface JournalPage {
  readonly total: number;
  readonly accepted: number;
  readonly rejected: number;
  readonly entries: readonly JournalEntry[];
}

export interface CompareResponse {
  readonly a: RunSummary | null;
  readonly b: RunSummary | null;
  readonly cases: readonly {
    readonly name: string;
    readonly a: boolean | null;
    readonly b: boolean | null;
  }[];
  readonly changed: number;
}

export interface HealthResponse {
  readonly ok?: boolean;
  readonly agent?: string;
  readonly auth?: string;
  readonly assets?: string;
  readonly uptimeMs?: number;
  readonly queued?: number;
  readonly maxQueue?: number;
  [key: string]: unknown;
}
