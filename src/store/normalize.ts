import type { CycleSummary, RunCase, RunSummary, VerifiedRow } from './types.js';

/**
 * 文件读数 → 公共形状。**只此一处**。
 *
 * 这个模块的存在理由是"同一份报告被解析两次就会长出两套宽容度"：
 * `eval --save` 写出来的报告有 v1/v2 两个结构版本（老报告没有 `schemaVersion`、
 * `cases[].failures` 可能是单数 `failure`），文件后端与回填脚本都要读它。两处各写
 * 一份解析，结果就是"看板显示 7/16、回填进库 6/16"——而没人能解释差的那一条。
 *
 * 三条宽容度，都只针对**历史格式**，不针对坏数据：
 * - 缺 `schemaVersion` ⇒ 1；
 * - `failures` 缺席但 `failure` 在场 ⇒ 当成一条；
 * - `passed` 与 `ok` 都认（`ok` 是早期字段名）。
 */

type Obj = Record<string, unknown>;

function obj(v: unknown): Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : {};
}

function n(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function s(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined;
}

function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

export function summaryFromReport(name: string, raw: unknown, mtime: string): RunSummary {
  const o = obj(raw);
  const total = n(o.total) ?? arr(o.cases).length;
  // 推算通过数时必须和 `casesFromReport` 用**同一条判定**（`passed === true || ok === true`）。
  // 只认 `passed` 的话，v1 报告（早期字段名是 `ok`）会出现"明细说 2 条通过、摘要说 1 条"
  // —— 这个模块存在的理由就是消灭这种两份宽容度。
  const passed =
    n(o.passed) ?? arr(o.cases).filter((c) => obj(c).passed === true || obj(c).ok === true).length;
  const costUsd = n(o.costUsd);
  const routeAccuracy = n(o.routeAccuracy);
  const routeCases = n(o.routeCases);
  const agent = s(o.agent);
  const model = s(o.model);
  const assets = s(o.assetFingerprint);
  const durationMs = n(o.durationMs);
  return {
    name,
    finishedAt: s(o.finishedAt) ?? mtime,
    total,
    passed,
    passRate: n(o.passRate) ?? (total === 0 ? 0 : passed / total),
    tokens: n(o.tokens) ?? 0,
    costUsd: o.costKnown === true ? (costUsd ?? null) : null,
    costKnown: o.costKnown === true,
    ...(routeAccuracy !== undefined ? { routeAccuracy } : {}),
    ...(routeCases !== undefined ? { routeCases } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(model !== undefined ? { model } : {}),
    schemaVersion: n(o.schemaVersion) ?? 1,
    ...(assets !== undefined ? { assetsFingerprint: assets } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    source: 'file',
  };
}

export function casesFromReport(raw: unknown): RunCase[] {
  return arr(obj(raw).cases).map((c) => {
    const x = obj(c);
    const failures = arr(x.failures)
      .map((f) => (typeof f === 'string' ? f : ''))
      .filter((f) => f !== '');
    const single = s(x.failure);
    const skills = arr(x.skills).filter((k): k is string => typeof k === 'string');
    const samples = n(x.samples);
    const passedSamples = n(x.passedSamples);
    return {
      name: String(x.name ?? ''),
      passed: x.passed === true || x.ok === true,
      tokens: n(x.tokens) ?? 0,
      iterations: n(x.iterations) ?? 0,
      ...(n(x.durationMs) !== undefined ? { durationMs: n(x.durationMs) as number } : {}),
      ...(s(x.stopReason) !== undefined ? { stopReason: s(x.stopReason) as string } : {}),
      ...(s(x.routedTo) !== undefined ? { routedTo: s(x.routedTo) as string } : {}),
      ...(s(x.task) !== undefined ? { task: s(x.task) as string } : {}),
      ...(s(x.excerpt) !== undefined ? { excerpt: s(x.excerpt) as string } : {}),
      ...(s(x.traceId) !== undefined ? { traceId: s(x.traceId) as string } : {}),
      ...(n(x.toolCalls) !== undefined ? { toolCalls: n(x.toolCalls) as number } : {}),
      ...(n(x.peakContextTokens) !== undefined
        ? { peakContextTokens: n(x.peakContextTokens) as number }
        : {}),
      ...(n(x.compactions) !== undefined ? { compactions: n(x.compactions) as number } : {}),
      // 单数 `failure` 只在老报告里出现；合并进数组，出口不留两种形状
      ...(failures.length > 0 ? { failures } : single !== undefined ? { failures: [single] } : {}),
      ...(samples !== undefined ? { samples } : {}),
      ...(passedSamples !== undefined ? { passedSamples } : {}),
      ...(skills.length > 0 ? { skills } : {}),
    };
  });
}

export function cycleSummaryFromRaw(raw: unknown, fallbackId: string): CycleSummary {
  const o = obj(raw);
  const accepted = arr(o.accepted);
  const verified = arr(o.verified);
  const acceptedIds = accepted.map((a) => String(obj(a).id ?? '')).filter((x) => x !== '');
  const targets = new Set<string>();
  for (const v of verified) {
    const t = obj(obj(obj(v).proposal).patch).target;
    if (typeof t === 'string') targets.add(t);
  }
  const tokens = n(o.tokens);
  const costUsd = n(o.costUsd);
  return {
    cycleId: s(o.cycleId) ?? fallbackId,
    at: s(o.at) ?? null,
    dryRun: o.dryRun === true,
    verified: verified.length,
    accepted: accepted.length,
    acceptedIds,
    targets: [...targets].sort(),
    ...(tokens !== undefined ? { tokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(typeof o.shrink === 'boolean' ? { shrink: o.shrink } : {}),
    source: 'file',
  };
}

export function verifiedFromRawCycle(
  raw: unknown,
  acceptedIds: ReadonlySet<string>,
): VerifiedRow[] {
  return arr(obj(raw).verified).map((v) => {
    const proposal = obj(obj(v).proposal);
    const patch = obj(proposal.patch);
    // 轮次记录里两边都是**完整报告**（`baseline` / `candidate`），不是 {passed,total}
    // 的小对象；采纳与否在顶层 `accepted` 里，不在单条验证记录上
    const baseline = obj(obj(v).baseline);
    const after = obj(obj(v).candidate);
    const gate = obj(obj(v).gate);
    const bp = n(baseline.passed);
    const bt = n(baseline.total);
    const ap = n(after.passed);
    const at = n(after.total);
    return {
      proposalId: String(proposal.id ?? ''),
      ...(s(patch.target) !== undefined ? { target: s(patch.target) as string } : {}),
      ...(s(obj(proposal.manifest).prediction) !== undefined
        ? { prediction: s(obj(proposal.manifest).prediction) as string }
        : {}),
      baseline: bp !== undefined && bt !== undefined ? { passed: bp, total: bt } : null,
      after: ap !== undefined && at !== undefined ? { passed: ap, total: at } : null,
      adopted: acceptedIds.has(String(proposal.id ?? '')),
      ...(s(gate.reason) !== undefined ? { gateReason: s(gate.reason) as string } : {}),
      ...(Object.keys(patch).length > 0 ? { patch } : {}),
    };
  });
}
