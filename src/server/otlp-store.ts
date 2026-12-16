/**
 * OTLP trace 入库：把线上服务导出的 trace 追加进 `traces.jsonl`（与本地 eval 的
 * `--keep-traces` 同一个文件），于是 `harness trace` / `harvest` / `evidence` 立刻
 * 就能像读本地 trace 一样读线上 trace。
 *
 * 幂等靠一份内容指纹索引（`.workspace/otlp/seen.json`）：OTLP 导出器在网络抖动时
 * 会重发整批，重复追加会让同一 traceId 在文件里出现多次、`harvest` 拒绝歧义
 * （`findTrace` 的 unique 口径）。指纹是 `traceFingerprint(trace)`（转换后对象的
 * sha256 前 32 位）—— 同一条 trace 重发同一份内容必然命中；同 traceId 但内容变了
 * （补了 span）算新版本，照样收（索引里留最近 8 个指纹）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { TOOL_INPUT_EVENT, type Trace } from '@migor/agentia';
import type { HarnessConfig } from '../config/index.js';
import { HarnessError } from '../errors.js';
import { readTraceLines } from '../run/trace/trace-read.js';
import { atomicWrite } from '../util/atomic.js';
import { otlpToTraces, traceFingerprint } from './otlp-invert.js';

interface SeenIndex {
  readonly schema: 1;
  readonly seen: Record<string, readonly string[]>;
}

const MAX_FINGERPRINTS_PER_TRACE = 8;
const seenPath = (config: HarnessConfig): string => join(config.workspaceDir, 'otlp', 'seen.json');

function readSeen(
  config: HarnessConfig,
  now: number = Date.now(),
): { index: SeenIndex; note?: string | undefined } {
  const path = seenPath(config);
  if (!existsSync(path)) return { index: { schema: 1, seen: {} } };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<SeenIndex>;
    if (raw.schema !== 1 || raw.seen === null || typeof raw.seen !== 'object') {
      throw new Error('缺少 schema/seen');
    }
    const seen: Record<string, readonly string[]> = {};
    for (const [id, fps] of Object.entries(raw.seen)) {
      if (Array.isArray(fps)) seen[id] = fps.filter((x): x is string => typeof x === 'string');
    }
    return { index: { schema: 1, seen } };
  } catch (err) {
    const keep = `${path}.corrupt-${now}`;
    try {
      atomicWrite(keep, readFileSync(path, 'utf8'));
    } catch {
      // 备份失败也继续；note 会说明
    }
    return {
      index: { schema: 1, seen: {} },
      note:
        `OTLP 幂等索引读不出来（${err instanceof Error ? err.message : String(err)}）—— ` +
        `已从空索引继续（旧文件留存为 ${keep}），重发的 trace 可能被重复追加`,
    };
  }
}

export interface IngestResult {
  /** 新追加的 trace 数 */
  readonly accepted: number;
  /** 指纹命中的重发数（幂等丢弃） */
  readonly duplicates: number;
  readonly traceIds: readonly string[];
  readonly note?: string | undefined;
}

/** OTLP/JSON 请求体 → 转换 → 幂等追加进 `traces.jsonl` */
export function ingestOtlp(config: HarnessConfig, body: unknown): IngestResult {
  const traces = otlpToTraces(body);
  if (traces.length === 0) return { accepted: 0, duplicates: 0, traceIds: [] };
  const { index, note } = readSeen(config);
  const seen: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(index.seen)) seen[k] = [...v];
  const fresh: Trace[] = [];
  let duplicates = 0;
  for (const t of traces) {
    const fp = traceFingerprint(t);
    const known = seen[t.traceId] ?? [];
    if (known.includes(fp)) {
      duplicates++;
      continue;
    }
    fresh.push(t);
    const next = [...known.filter((x) => x !== fp), fp].slice(-MAX_FINGERPRINTS_PER_TRACE);
    seen[t.traceId] = next;
  }
  if (fresh.length > 0) {
    mkdirSync(dirname(config.tracesPath), { recursive: true });
    const lines = fresh.map((t) => JSON.stringify(t)).join('\n');
    try {
      // 追加而不是整份重写：`traces.jsonl` 会随线上流量涨大，而重写还会与并发的
      // 本地 `--keep-traces` 互相覆盖。O_APPEND 的单次写入在 POSIX 上是原子的
      appendFileSync(config.tracesPath, `${lines}\n`, { encoding: 'utf8' });
    } catch (e) {
      throw new HarnessError(
        'control.invalid',
        `trace 落盘失败（${config.tracesPath}）：${e instanceof Error ? e.message : String(e)}`,
        e,
      );
    }
    const path = seenPath(config);
    mkdirSync(dirname(path), { recursive: true });
    atomicWrite(path, `${JSON.stringify({ schema: 1, seen } satisfies SeenIndex, null, 2)}\n`);
  }
  return {
    accepted: fresh.length,
    duplicates,
    traceIds: traces.map((t) => t.traceId),
    ...(note !== undefined ? { note } : {}),
  };
}

export interface TraceSummary {
  readonly traceId: string;
  readonly status: 'ok' | 'error';
  readonly spans: number;
  readonly toolCalls: number;
  readonly tokens: number;
  readonly costUsd?: number | undefined;
  readonly startedAt: string;
  readonly endedAt?: string | undefined;
  /** root span 上的 `promptVersion`（服务 trace 的版本标签），没有就缺席 */
  readonly promptVersion?: string | undefined;
}

function summarize(t: Trace): TraceSummary {
  const starts = t.spans.map((s) => s.startedAt);
  const ends = t.spans.map((s) => s.endedAt ?? s.startedAt);
  const startedAt = Math.min(...starts);
  const endedAt = Math.max(...ends);
  const root = t.spans.find((s) => s.spanId === t.rootSpanId);
  const pv = root?.attributes.promptVersion;
  const u = t.totalUsage;
  return {
    traceId: t.traceId,
    status: t.status,
    spans: t.spans.length,
    toolCalls: t.spans.reduce(
      (n, s) => n + s.events.filter((e) => e.name === TOOL_INPUT_EVENT).length,
      0,
    ),
    tokens: u.inputTokens + u.outputTokens,
    ...(u.costEstimate !== undefined ? { costUsd: u.costEstimate } : {}),
    startedAt: new Date(Number.isFinite(startedAt) ? startedAt : 0).toISOString(),
    endedAt: new Date(Number.isFinite(endedAt) ? endedAt : 0).toISOString(),
    ...(typeof pv === 'string' ? { promptVersion: pv } : {}),
  };
}

/** 读 `traces.jsonl`（容忍没有文件），返回最近的摘要（新在前） */
export function listTraceSummaries(
  config: HarnessConfig,
  opts: { limit?: number | undefined; status?: 'ok' | 'error' | undefined } = {},
): { traces: TraceSummary[]; bad: number; total: number } {
  if (!existsSync(config.tracesPath)) return { traces: [], bad: 0, total: 0 };
  const read = readTraceLines(config.tracesPath);
  const filtered =
    opts.status === undefined ? read.traces : read.traces.filter((t) => t.status === opts.status);
  const limit = Math.max(1, Math.min(200, opts.limit ?? 20));
  const recent = [...filtered].reverse().slice(0, limit);
  return {
    traces: recent.map(summarize),
    bad: read.bad,
    total: read.traces.length,
  };
}

/** 按完整 traceId 或唯一前缀找一条（找 `traces.jsonl`；不存在 / 歧义都抛错） */
export function findTraceInFile(config: HarnessConfig, prefix: string): Trace {
  if (!existsSync(config.tracesPath)) {
    throw new HarnessError('control.not_found', `还没有落过 trace（${config.tracesPath} 不存在）`);
  }
  const hits = readTraceLines(config.tracesPath).traces.filter((t) => t.traceId.startsWith(prefix));
  if (hits.length === 0) {
    throw new HarnessError('control.not_found', `没有以 "${prefix}" 开头的 trace`);
  }
  const exact = hits.find((t) => t.traceId === prefix);
  if (exact !== undefined) return exact;
  if (hits.length > 1) {
    throw new HarnessError(
      'control.conflict',
      `"${prefix}" 匹配到 ${hits.length} 条 trace —— 请用完整的 traceId 精确定位`,
    );
  }
  return hits[0] as Trace;
}
