/**
 * OTLP/JSON → harness 内部 `Trace` 的逆向投射。
 *
 * 为什么需要它：agentia-service 已经能把 trace 按 OTLP 导出（`@migor/agentia` 的
 * `createOtlpExporter`），而 harness 的 `trace` / `harvest` / `evidence` 只认本地
 * `traces.jsonl`。没有这一步，线上 trace 只能人工搬 JSON（或永远留在日志里），
 * 「线上失败 → 回流用例」这条飞轮就没有入口。
 *
 * 三条如实记下的边界（OTLP 导出是**有损**的，反推只能尽力而为）：
 * 1. `span.kind` 在 OTLP 里一律是 INTERNAL：这里按「根 → run；带 chat/usage →
 *    llm.turn；其余 → capability」反推。harness 自产 trace 的三种 kind 恰好按这个
 *    规则可分，而投影出来的 `execute_tool` span 会被归成 capability（名字带前缀，
 *    不会误配技能名）。
 * 2. `id` 保持线缆形态（trace 32-hex、span 16-hex）：内部 UUID 在导出时被压缩过，
 *    原样还原只会造假。harness 只要求同一 trace 内引用一致。
 * 3. 事件 body 是对象时导出器会把字段摊成 attributes：这里按「单键 `body` → 解析；
 *    多键 → 键值对象」还原；嵌套对象被 JSON.stringify 过，无法与普通字符串区分，
 *    保持字符串原样（`tool.input` 的字段都是扁平原始值，不受影响）。
 */
import { createHash } from 'node:crypto';
import type { Span, SpanError, SpanEvent, SpanKind, Trace, Usage } from '@migor/agentia';
import { HarnessError } from '../errors.js';

type AnyValue = {
  readonly stringValue?: unknown;
  readonly intValue?: unknown;
  readonly doubleValue?: unknown;
  readonly boolValue?: unknown;
  readonly arrayValue?: { readonly values?: readonly AnyValue[] };
  readonly kvlistValue?: {
    readonly values?: readonly { readonly key?: unknown; readonly value?: AnyValue }[];
  };
  readonly bytesValue?: unknown;
};
interface RawAttr {
  readonly key?: unknown;
  readonly value?: AnyValue;
}
interface RawEvent {
  readonly timeUnixNano?: unknown;
  readonly name?: unknown;
  readonly attributes?: readonly RawAttr[];
}
interface RawStatus {
  readonly code?: unknown;
  readonly message?: unknown;
}
interface RawSpan {
  readonly traceId?: unknown;
  readonly spanId?: unknown;
  readonly parentSpanId?: unknown;
  readonly name?: unknown;
  readonly startTimeUnixNano?: unknown;
  readonly endTimeUnixNano?: unknown;
  readonly attributes?: readonly RawAttr[];
  readonly events?: readonly RawEvent[];
  readonly status?: RawStatus;
}
interface RawScopeSpans {
  readonly spans?: readonly RawSpan[];
}
interface RawResourceSpans {
  readonly scopeSpans?: readonly RawScopeSpans[];
}

function invalid(msg: string): never {
  throw new HarnessError('control.invalid', `OTLP 请求体不合法：${msg}`);
}

function anyOf(v: AnyValue | undefined): unknown {
  if (v === undefined || v === null || typeof v !== 'object') return undefined;
  if ('stringValue' in v) return v.stringValue;
  if ('boolValue' in v) return v.boolValue;
  if ('intValue' in v) {
    const n = Number(v.intValue);
    return Number.isFinite(n) ? n : v.intValue;
  }
  if ('doubleValue' in v) return v.doubleValue;
  if ('bytesValue' in v) return v.bytesValue;
  if ('arrayValue' in v) {
    return Array.isArray(v.arrayValue?.values) ? v.arrayValue.values.map(anyOf) : [];
  }
  if ('kvlistValue' in v) {
    const out: Record<string, unknown> = {};
    for (const kv of v.kvlistValue?.values ?? []) {
      if (typeof kv.key === 'string') out[kv.key] = anyOf(kv.value);
    }
    return out;
  }
  return undefined;
}

/** 内部 span.attributes 只收标量；嵌套值序列化成字符串（与导出器相反方向） */
function scalar(v: unknown): string | number | boolean | undefined {
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
  if (v === undefined || v === null) return undefined;
  return JSON.stringify(v);
}

function attrsOf(raw: readonly RawAttr[] | undefined): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const a of raw ?? []) {
    if (typeof a.key !== 'string') continue;
    const v = scalar(anyOf(a.value));
    if (v !== undefined) out[a.key] = v;
  }
  return out;
}

function millisOf(nano: unknown): number | undefined {
  if (typeof nano !== 'string' && typeof nano !== 'number') return undefined;
  const s = String(nano);
  if (!/^\d+$/.test(s)) return undefined;
  return Number(BigInt(s) / 1_000_000n);
}

function deepScalar(v: unknown): unknown {
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
  if (Array.isArray(v)) return v.map(deepScalar);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = deepScalar(x);
    return out;
  }
  return v;
}

function eventBodyOf(attrs: Record<string, string | number | boolean>): unknown {
  const keys = Object.keys(attrs);
  if (keys.length === 0) return undefined;
  if (keys.length === 1 && keys[0] === 'body') {
    const raw = attrs.body;
    if (typeof raw !== 'string') return raw;
    try {
      return deepScalar(JSON.parse(raw));
    } catch {
      return raw;
    }
  }
  return attrs;
}

function eventOf(e: RawEvent): SpanEvent | undefined {
  if (typeof e.name !== 'string' || e.name === '') return undefined;
  const time = millisOf(e.timeUnixNano);
  if (time === undefined) return undefined;
  const attrs = attrsOf(e.attributes);
  return { time, name: e.name, body: eventBodyOf(attrs) };
}

function usageOf(attrs: Record<string, string | number | boolean>): Usage | undefined {
  const has = Object.keys(attrs).some((k) => k.startsWith('usage.'));
  if (!has) return undefined;
  const num = (k: string): number => {
    const v = attrs[k];
    return typeof v === 'number' && Number.isFinite(v) ? v : 0;
  };
  const cost = attrs['usage.costEstimate'];
  const u: Usage = {
    inputTokens: num('usage.inputTokens'),
    outputTokens: num('usage.outputTokens'),
    cacheReadTokens: num('usage.cacheReadTokens'),
    cacheCreationTokens: num('usage.cacheCreationTokens'),
    ...(typeof cost === 'number' ? { costEstimate: cost } : {}),
  };
  return u;
}

function stripUsage(
  attrs: Record<string, string | number | boolean>,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (!k.startsWith('usage.')) out[k] = v;
  }
  return out;
}

function kindOf(span: Omit<Span, 'kind'>, isRoot: boolean): SpanKind {
  if (isRoot) return 'run';
  const op = span.attributes['gen_ai.operation.name'];
  if (op === 'chat' || span.usage !== undefined) return 'llm.turn';
  return 'capability';
}

function errorOf(
  status: RawStatus | undefined,
  attrs: Record<string, string | number | boolean>,
): SpanError | undefined {
  if (Number(status?.code) !== 2) return undefined;
  const msg =
    typeof status?.message === 'string' && status.message !== '' ? status.message : 'OTLP error';
  const type = typeof attrs['error.type'] === 'string' ? attrs['error.type'] : 'error';
  return { type, message: msg, retryable: false };
}

function spanOf(raw: RawSpan, idx: number): Span {
  const traceId = typeof raw.traceId === 'string' && raw.traceId !== '' ? raw.traceId : '';
  const spanId = typeof raw.spanId === 'string' && raw.spanId !== '' ? raw.spanId : '';
  if (traceId === '' || spanId === '') invalid(`第 ${idx + 1} 个 span 缺少 traceId/spanId`);
  const startedAt = millisOf(raw.startTimeUnixNano);
  if (startedAt === undefined) invalid(`span ${spanId} 缺少 startTimeUnixNano`);
  const allAttrs = attrsOf(raw.attributes);
  const usage = usageOf(allAttrs);
  const attributes = stripUsage(allAttrs);
  const parent =
    typeof raw.parentSpanId === 'string' && raw.parentSpanId !== '' ? raw.parentSpanId : null;
  const endedAt = millisOf(raw.endTimeUnixNano);
  const error = errorOf(raw.status, attributes);
  const events = (raw.events ?? []).map(eventOf).filter((e): e is SpanEvent => e !== undefined);
  const base: Omit<Span, 'kind'> = {
    spanId,
    traceId,
    parentSpanId: parent,
    name: typeof raw.name === 'string' ? raw.name : spanId,
    startedAt,
    ...(endedAt !== undefined ? { endedAt } : {}),
    status: error === undefined ? 'ok' : 'error',
    ...(error !== undefined ? { error } : {}),
    ...(usage !== undefined ? { usage } : {}),
    attributes,
    events,
  };
  return { ...base, kind: kindOf(base, parent === null) };
}

function traceOf(traceId: string, spans: readonly Span[]): Trace {
  const root =
    spans.find((s) => s.parentSpanId === null) ??
    [...spans].sort((a, b) => a.startedAt - b.startedAt)[0];
  const rootId = root?.spanId ?? spans[0]?.spanId ?? '';
  const total: Usage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  };
  let cost: number | undefined;
  for (const s of spans) {
    if (s.kind !== 'llm.turn' || s.usage === undefined) continue;
    total.inputTokens += s.usage.inputTokens;
    total.outputTokens += s.usage.outputTokens;
    total.cacheReadTokens += s.usage.cacheReadTokens;
    total.cacheCreationTokens += s.usage.cacheCreationTokens;
    if (s.usage.costEstimate !== undefined) cost = (cost ?? 0) + s.usage.costEstimate;
  }
  return {
    traceId,
    rootSpanId: rootId,
    spans: [...spans],
    status: spans.some((s) => s.status === 'error') ? 'error' : 'ok',
    totalUsage: cost !== undefined ? { ...total, costEstimate: cost } : total,
  };
}

/** OTLP/JSON 导出批次 → 内部 Trace 列表（按 traceId 分组；形状不对就 400，不静默丢） */
export function otlpToTraces(body: unknown): Trace[] {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    invalid('请求体必须是 JSON 对象（OTLP/JSON）');
  }
  const rs = (body as { resourceSpans?: unknown }).resourceSpans;
  if (!Array.isArray(rs)) invalid('缺少 resourceSpans 数组');
  const grouped = new Map<string, Span[]>();
  let n = 0;
  for (const r of rs as RawResourceSpans[]) {
    if (r === null || typeof r !== 'object') continue;
    for (const scope of r.scopeSpans ?? []) {
      if (scope === null || typeof scope !== 'object') continue;
      for (const raw of scope.spans ?? []) {
        if (raw === null || typeof raw !== 'object') continue;
        const span = spanOf(raw, n);
        n++;
        const list = grouped.get(span.traceId) ?? [];
        list.push(span);
        grouped.set(span.traceId, list);
      }
    }
  }
  const out: Trace[] = [];
  for (const [traceId, spans] of grouped) out.push(traceOf(traceId, spans));
  return out;
}

/** 内容指纹（幂等：同一条 trace 重发不重复入库） */
export function traceFingerprint(trace: Trace): string {
  return createHash('sha256').update(JSON.stringify(trace)).digest('hex').slice(0, 32);
}
