import { existsSync, readFileSync } from 'node:fs';
import type { PgClient } from '@migor/agentia-pg';
import type { HarnessConfig } from '../config/index.js';
import { HarnessError } from '../errors.js';
import { readCycles } from '../rsi/record/cycles.js';
import { readJournal } from '../rsi/record/journal.js';
import { spendWindowPath } from '../rsi/record/spend-ledger.js';
import { storeWorkspace } from './connect.js';
import { casesFromReport, summaryFromReport } from './normalize.js';
import { listReports, loadReport } from './read/reports.js';
import { contentHash } from './types.js';

/**
 * 回填：把工作区里的**文件读数**写进库。
 *
 * 这是"文件是真相、库是投影"这条路线的执行者 —— 它必须满足三条性质：
 *
 * 1. **幂等**。同一份工作区跑十遍，库里的行数不变。身份用内容指纹（`content_hash`
 *    对报告、`line_hash` 对账本行），不用文件名+时间：文件被 prettier 重排不该算新版本，
 *    而"同一个名字、内容换了"必须算。
 * 2. **全或无**。一趟回填在一个事务里（调用方给的是**单连接**，见 `connect.ts`）：
 *    半途失败留下半套读数，看板上就是"报告 3 份、账本 2 条"，而人会以为是数据丢了。
 * 3. **不静默跳过坏记录**。坏报告由 `listReports` 归到 `invalid` 并计数；坏轮次/坏账本
 *    直接抛（它们是审计证据，坏一条就该停下——与 CLI 同一口径）。
 */

export interface Counts {
  inserted: number;
  updated: number;
  skipped: number;
}

export interface SyncReport {
  readonly workspace: string;
  readonly runs: Counts;
  readonly cycles: Counts;
  readonly journal: Counts;
  readonly spend: 'saved' | 'skipped' | 'absent';
  /** 读不动、因而没进库的报告（名字 + 原因）。空数组 = 全部干净 */
  readonly invalid: readonly { name: string; reason: string }[];
}

/** 单份报告 > 2MB 就不存副本：库是查询面，不是证据仓库（原件留在盘上） */
const MAX_RAW_BYTES = 2 * 1024 * 1024;

export async function syncWorkspace(
  client: PgClient,
  config: HarnessConfig,
  log: (line: string) => void = () => undefined,
): Promise<SyncReport> {
  const workspace = storeWorkspace(config);
  const runs: Counts = { inserted: 0, updated: 0, skipped: 0 };
  const cycles: Counts = { inserted: 0, updated: 0, skipped: 0 };
  const journal: Counts = { inserted: 0, updated: 0, skipped: 0 };
  const invalid: { name: string; reason: string }[] = [];
  let spend: SyncReport['spend'] = 'absent';

  await client.query('BEGIN');
  try {
    await client.query(
      `insert into harness_workspace (workspace, root, app_name, last_sync_at)
       values ($1, $2, $3, now())
       on conflict (workspace) do update
         set root = excluded.root, app_name = excluded.app_name, last_sync_at = now()`,
      [workspace, config.root, config.appName],
    );

    const listed = listReports(config);
    invalid.push(...listed.invalid);
    for (const item of listed.reports) {
      const one = loadReport(config, item.name);
      if (!one.ok) {
        invalid.push({ name: item.name, reason: one.why });
        continue;
      }
      const outcome = await recordRun(
        client,
        workspace,
        item.name,
        one.report.raw,
        one.report.mtime,
      );
      runs[outcome] += 1;
    }
    log(`报告：新增 ${runs.inserted} · 更新 ${runs.updated} · 未变 ${runs.skipped}`);

    for (const record of readCycles(config)) {
      const outcome = await recordCycle(client, workspace, record);
      cycles[outcome] += 1;
    }
    log(`轮次：新增 ${cycles.inserted} · 更新 ${cycles.updated} · 未变 ${cycles.skipped}`);

    const entries = readJournal(config);
    for (const [seq, entry] of entries.entries()) {
      const outcome = await appendJournal(client, workspace, entry, seq);
      journal[outcome] += 1;
    }
    log(`账本：新增 ${journal.inserted} · 未变 ${journal.skipped}`);

    spend = await recordSpend(client, workspace, config);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw new HarnessError(
      'store.unavailable',
      `回填失败，已回滚（库与盘保持回填前的状态）：${e instanceof Error ? e.message : String(e)}`,
      e,
    );
  }

  return { workspace, runs, cycles, journal, spend, invalid };
}

/** 写入一份报告。返回值决定计数怎么加（`inserted` / `updated` / `skipped`） */
export async function recordRun(
  client: PgClient,
  workspace: string,
  name: string,
  raw: unknown,
  mtime: string,
): Promise<keyof Counts> {
  const summary = summaryFromReport(name, raw, mtime);
  const cases = casesFromReport(raw);
  const hash = contentHash(raw);

  const existing = await client.query(
    'select id, content_hash from harness_eval_run where workspace = $1 and name = $2',
    [workspace, name],
  );
  const prev = existing.rows[0] as { id?: unknown; content_hash?: unknown } | undefined;
  if (prev !== undefined && prev.content_hash === hash) return 'skipped';

  const rawText = JSON.stringify(raw ?? null);
  const keepRaw = rawText.length <= MAX_RAW_BYTES;
  const upsert = await client.query(
    `insert into harness_eval_run
       (workspace, name, finished_at, agent, model, schema_version, total, passed, pass_rate,
        tokens, cost_usd, cost_known, route_accuracy, route_cases, assets_fingerprint,
        content_hash, raw_path, raw)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
     on conflict (workspace, name) do update set
       finished_at = excluded.finished_at, agent = excluded.agent, model = excluded.model,
       schema_version = excluded.schema_version, total = excluded.total, passed = excluded.passed,
       pass_rate = excluded.pass_rate, tokens = excluded.tokens, cost_usd = excluded.cost_usd,
       cost_known = excluded.cost_known, route_accuracy = excluded.route_accuracy,
       route_cases = excluded.route_cases, assets_fingerprint = excluded.assets_fingerprint,
       content_hash = excluded.content_hash, raw_path = excluded.raw_path, raw = excluded.raw,
       ingested_at = now()
     returning id`,
    [
      workspace,
      name,
      summary.finishedAt,
      summary.agent ?? null,
      summary.model ?? null,
      summary.schemaVersion,
      summary.total,
      summary.passed,
      summary.passRate,
      summary.tokens,
      summary.costUsd,
      summary.costKnown,
      summary.routeAccuracy ?? null,
      summary.routeCases ?? null,
      summary.assetsFingerprint ?? null,
      hash,
      `reports/${name}`,
      keepRaw ? rawText : null,
    ],
  );
  const id = (upsert.rows[0] as { id?: unknown } | undefined)?.id;
  if (id === undefined || id === null) {
    throw new HarnessError('store.bad_reading', `报告 ${name} 写入后没有拿到 id`);
  }
  // 用例明细整体替换：一条用例改名/删掉时，残留的旧行会让"哪条失败"多出一条
  await client.query('delete from harness_eval_case where run_id = $1', [id]);
  for (const c of cases) {
    await client.query(
      `insert into harness_eval_case
         (run_id, name, passed, tokens, iterations, peak_context_tokens, compactions, tool_calls,
          duration_ms, stop_reason, routed_to, trace_id, task, excerpt, failures, skills,
          samples, passed_samples)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       on conflict (run_id, name) do nothing`,
      [
        id,
        c.name,
        c.passed,
        c.tokens,
        c.iterations,
        c.peakContextTokens ?? null,
        c.compactions ?? null,
        c.toolCalls ?? null,
        c.durationMs ?? null,
        c.stopReason ?? null,
        c.routedTo ?? null,
        c.traceId ?? null,
        c.task ?? null,
        c.excerpt ?? null,
        c.failures === undefined ? null : JSON.stringify(c.failures),
        c.skills === undefined ? null : JSON.stringify(c.skills),
        c.samples ?? null,
        c.passedSamples ?? null,
      ],
    );
  }
  return prev === undefined ? 'inserted' : 'updated';
}

type CycleRecord = ReturnType<typeof readCycles>[number];

export async function recordCycle(
  client: PgClient,
  workspace: string,
  record: CycleRecord,
): Promise<keyof Counts> {
  // `path` 是宿主机绝对路径，不进库（进库就会随备份、导出、截图外流）
  const { path: _path, ...rest } = record;
  void _path;
  const hash = contentHash(rest);
  const existing = await client.query(
    'select content_hash from harness_rsi_cycle where workspace = $1 and cycle_id = $2',
    [workspace, record.cycleId],
  );
  const prev = existing.rows[0] as { content_hash?: unknown } | undefined;
  if (prev !== undefined && prev.content_hash === hash) return 'skipped';

  const targets = new Set<string>();
  for (const v of record.verified) {
    const t = v.proposal.patch?.target;
    if (typeof t === 'string') targets.add(t);
  }
  const upsert = await client.query(
    `insert into harness_rsi_cycle
       (workspace, cycle_id, at, time_ms, dry_run, schema_version, holdout_batch, shrink,
        verified_count, accepted_count, tokens, cost_usd, content_hash, raw_path, raw)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     on conflict (workspace, cycle_id) do update set
       at = excluded.at, dry_run = excluded.dry_run, schema_version = excluded.schema_version,
       holdout_batch = excluded.holdout_batch, shrink = excluded.shrink,
       verified_count = excluded.verified_count, accepted_count = excluded.accepted_count,
       tokens = excluded.tokens, cost_usd = excluded.cost_usd, content_hash = excluded.content_hash,
       raw_path = excluded.raw_path, raw = excluded.raw
     returning id`,
    [
      workspace,
      record.cycleId,
      record.at ?? null,
      record.timeMs,
      record.dryRun,
      record.schemaVersion,
      // 列是 text，记录里是批次对象：存**批号**。此前这里传的是对象而读侧把它当
      // 字符串丢掉（见 `cycles.ts` 的 `holdoutBatchOf`），于是这一列从来只有 null
      record.holdoutBatch === undefined ? null : String(record.holdoutBatch.phase),
      // 库里的列是 boolean（「这一轮是不是简化轮」），记录里是完整状态对象
      record.shrink?.required ?? null,
      record.verified.length,
      record.accepted.length,
      record.tokens ?? null,
      record.costUsd ?? null,
      hash,
      `${record.cycleId}.json`,
      JSON.stringify(rest),
    ],
  );
  const id = (upsert.rows[0] as { id?: unknown } | undefined)?.id;
  if (id === undefined || id === null) {
    throw new HarnessError('store.bad_reading', `轮次 ${record.cycleId} 写入后没有拿到 id`);
  }
  await client.query('delete from harness_rsi_verified where cycle_id = $1', [id]);
  await client.query('delete from harness_rsi_accepted where cycle_id = $1', [id]);
  const acceptedIds = new Set(record.accepted.map((p) => p.id));
  for (const v of record.verified) {
    const gate = v.gate as { reason?: unknown } | undefined;
    await client.query(
      `insert into harness_rsi_verified
         (cycle_id, proposal_id, target, prediction, baseline_passed, baseline_total,
          after_passed, after_total, adopted, gate_reason, patch)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        id,
        v.proposal.id,
        v.proposal.patch?.target ?? null,
        v.proposal.manifest?.prediction ?? null,
        v.baseline.passed,
        v.baseline.total,
        v.candidate.passed,
        v.candidate.total,
        acceptedIds.has(v.proposal.id),
        typeof gate?.reason === 'string' ? gate.reason : null,
        v.proposal.patch === undefined ? null : JSON.stringify(v.proposal.patch),
      ],
    );
  }
  for (const p of record.accepted) {
    await client.query(
      `insert into harness_rsi_accepted (cycle_id, proposal_id, target)
       values ($1, $2, $3) on conflict do nothing`,
      [id, p.id, p.patch?.target ?? null],
    );
  }
  void [...targets];
  return prev === undefined ? 'inserted' : 'updated';
}

type JournalRecord = ReturnType<typeof readJournal>[number];

export async function appendJournal(
  client: PgClient,
  workspace: string,
  entry: JournalRecord,
  seq: number,
): Promise<keyof Counts> {
  const hash = contentHash({ seq, entry });
  const res = await client.query(
    `insert into harness_rsi_journal
       (workspace, seq, at, proposal_id, kind, status, target, reason, blurb, ablated, reverted,
        assets_before, assets_after, before_text, after_text, payload, line_hash)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
     on conflict (workspace, line_hash) do nothing`,
    [
      workspace,
      seq,
      new Date(entry.at).toISOString(),
      entry.proposalId,
      entry.kind ?? 'asset',
      entry.status,
      entry.target,
      entry.reason,
      entry.manifest?.prediction ?? null,
      entry.ablated === true,
      entry.reverted === true,
      entry.assetsBefore,
      entry.assetsAfter,
      entry.before,
      entry.after,
      JSON.stringify(entry),
      hash,
    ],
  );
  const affected = res.rowCount ?? res.affectedRows ?? 0;
  return affected > 0 ? 'inserted' : 'skipped';
}

async function recordSpend(
  client: PgClient,
  workspace: string,
  config: HarnessConfig,
): Promise<SyncReport['spend']> {
  const path = spendWindowPath(config);
  if (!existsSync(path)) return 'absent';
  let parsed: { startedAt?: unknown; usd?: unknown; tokens?: unknown; runs?: unknown };
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as typeof parsed;
  } catch {
    // 预算窗口坏了：不写库、也不猜一个 0（0 会被读成"这个窗口没花钱"）
    return 'absent';
  }
  if (typeof parsed.startedAt !== 'number') return 'absent';
  await client.query(
    `insert into harness_rsi_spend (workspace, started_at, usd, tokens, runs)
     values ($1, $2, $3, $4, $5)
     on conflict (workspace, started_at) do update
       set usd = excluded.usd, tokens = excluded.tokens, runs = excluded.runs, captured_at = now()`,
    [
      workspace,
      new Date(parsed.startedAt).toISOString(),
      typeof parsed.usd === 'number' ? parsed.usd : 0,
      typeof parsed.tokens === 'number' ? parsed.tokens : 0,
      typeof parsed.runs === 'number' ? parsed.runs : 0,
    ],
  );
  return 'saved';
}
