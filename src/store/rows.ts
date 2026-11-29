import type { CycleSummary, JournalEntryView, RunCase, RunSummary, VerifiedRow } from './types.js';

/**
 * 行 → 读数。**唯一**做类型收敛的地方。
 *
 * 为什么值得单独一个文件：PG 驱动返回的 `unknown[]` 里，`numeric` 是字符串、
 * `bigint` 可能是字符串（超过 2^53 时必然）、`timestamptz` 在 node-postgres 里是
 * `Date` 而 PGlite 里可能是串。这些差异如果散在十几个查询里，每个查询都会长一份
 * `Number(x ?? 0)`，而其中总会有一处把"没有读数"写成 0 —— 那正是成本归因最怕的事
 * （0 元与不知道是两件事）。
 *
 * 所以：**缺值一律返回 `null`/`undefined`，由调用方决定怎么展示**。
 */

export function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function bool(v: unknown): boolean {
  return v === true || v === 't' || v === 'true' || v === 1 || v === '1';
}

export function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

/** timestamptz 在两个驱动下形态不同，出口只留 ISO 一个口径 */
export function iso(v: unknown): string | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof v === 'string' && v !== '') {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

export function rowToRun(v: unknown): RunSummary {
  const o = (v ?? {}) as Record<string, unknown>;
  const total = num(o.total) ?? 0;
  const passed = num(o.passed) ?? 0;
  const routeAccuracy = num(o.route_accuracy);
  const routeCases = num(o.route_cases);
  const durationMs = num(o.duration_ms);
  const agent = str(o.agent);
  const model = str(o.model);
  const assets = str(o.assets_fingerprint);
  return {
    name: String(o.name ?? ''),
    finishedAt: iso(o.finished_at) ?? iso(o.ingested_at),
    total,
    passed,
    passRate: num(o.pass_rate) ?? (total === 0 ? 0 : passed / total),
    tokens: num(o.tokens) ?? 0,
    costUsd: num(o.cost_usd),
    costKnown: bool(o.cost_known),
    ...(routeAccuracy !== null ? { routeAccuracy } : {}),
    ...(routeCases !== null ? { routeCases } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(model !== undefined ? { model } : {}),
    schemaVersion: num(o.schema_version) ?? 1,
    ...(assets !== undefined ? { assetsFingerprint: assets } : {}),
    ...(durationMs !== null ? { durationMs } : {}),
    source: 'postgres',
  };
}

export function rowToCase(v: unknown): RunCase {
  const o = (v ?? {}) as Record<string, unknown>;
  const durationMs = num(o.duration_ms);
  const stopReason = str(o.stop_reason);
  const routedTo = str(o.routed_to);
  const excerpt = str(o.excerpt);
  const traceId = str(o.trace_id);
  const toolCalls = num(o.tool_calls);
  const peak = num(o.peak_context_tokens);
  const compactions = num(o.compactions);
  const task = str(o.task);
  const skills = Array.isArray(o.skills)
    ? o.skills.filter((k): k is string => typeof k === 'string')
    : [];
  const failures = Array.isArray(o.failures)
    ? o.failures.filter((f): f is string => typeof f === 'string')
    : [];
  const samples = num(o.samples);
  const passedSamples = num(o.passed_samples);
  return {
    name: String(o.name ?? ''),
    passed: bool(o.passed),
    tokens: num(o.tokens) ?? 0,
    iterations: num(o.iterations) ?? 0,
    ...(durationMs !== null ? { durationMs } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(routedTo !== undefined ? { routedTo } : {}),
    ...(excerpt !== undefined ? { excerpt } : {}),
    ...(traceId !== undefined ? { traceId } : {}),
    ...(toolCalls !== null ? { toolCalls } : {}),
    ...(peak !== null ? { peakContextTokens: peak } : {}),
    ...(compactions !== null ? { compactions } : {}),
    ...(task !== undefined ? { task } : {}),
    ...(failures.length > 0 ? { failures } : {}),
    ...(skills.length > 0 ? { skills } : {}),
    ...(samples !== null ? { samples } : {}),
    ...(passedSamples !== null ? { passedSamples } : {}),
  };
}

export function rowToCycle(v: unknown): CycleSummary {
  const o = (v ?? {}) as Record<string, unknown>;
  const ids = Array.isArray(o.accepted_ids) ? o.accepted_ids.map((x) => String(x)) : [];
  const targets = Array.isArray(o.targets) ? o.targets.map((x) => String(x)) : [];
  const tokens = num(o.tokens);
  const costUsd = num(o.cost_usd);
  const shrink = typeof o.shrink === 'boolean' ? o.shrink : undefined;
  return {
    cycleId: String(o.cycle_id ?? ''),
    at: iso(o.at),
    dryRun: bool(o.dry_run),
    verified: num(o.verified_count) ?? 0,
    accepted: num(o.accepted_count) ?? ids.length,
    acceptedIds: ids,
    targets,
    ...(tokens !== null ? { tokens } : {}),
    ...(costUsd !== null ? { costUsd } : {}),
    ...(shrink !== undefined ? { shrink } : {}),
    source: 'postgres',
  };
}

export function rowToVerified(v: unknown): VerifiedRow {
  const o = (v ?? {}) as Record<string, unknown>;
  const target = str(o.target);
  const prediction = str(o.prediction);
  const gate = str(o.gate_reason);
  const bp = num(o.baseline_passed);
  const bt = num(o.baseline_total);
  const ap = num(o.after_passed);
  const at = num(o.after_total);
  return {
    proposalId: String(o.proposal_id ?? ''),
    ...(target !== undefined ? { target } : {}),
    ...(prediction !== undefined ? { prediction } : {}),
    baseline: bp !== null && bt !== null ? { passed: bp, total: bt } : null,
    after: ap !== null && at !== null ? { passed: ap, total: at } : null,
    adopted: bool(o.adopted),
    ...(gate !== undefined && gate !== '' ? { gateReason: gate } : {}),
    ...(o.patch !== undefined && o.patch !== null ? { patch: o.patch } : {}),
  };
}

export function rowToJournal(v: unknown): JournalEntryView {
  const o = (v ?? {}) as Record<string, unknown>;
  const at = o.at instanceof Date ? o.at.getTime() : new Date(String(o.at ?? 0)).getTime();
  const prediction = str(o.blurb);
  const assetsBefore = str(o.assets_before);
  const assetsAfter = str(o.assets_after);
  const before = str(o.before_text);
  const after = str(o.after_text);
  return {
    seq: num(o.seq) ?? 0,
    at: Number.isFinite(at) ? at : 0,
    proposalId: String(o.proposal_id ?? ''),
    kind: o.kind === 'code' ? 'code' : 'asset',
    status: o.status === 'rejected' ? 'rejected' : 'accepted',
    target: String(o.target ?? ''),
    reason: String(o.reason ?? ''),
    ...(prediction !== undefined ? { prediction } : {}),
    ablated: bool(o.ablated),
    reverted: bool(o.reverted),
    ...(assetsBefore !== undefined ? { assetsBefore } : {}),
    ...(assetsAfter !== undefined ? { assetsAfter } : {}),
    ...(before !== undefined ? { before } : {}),
    ...(after !== undefined ? { after } : {}),
    ...(o.payload !== undefined && o.payload !== null ? { payload: o.payload } : {}),
    source: 'postgres',
  };
}
