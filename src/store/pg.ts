import type { PgClient } from '@migor/agentia-pg';
import {
  bool,
  iso,
  num,
  rowToCase,
  rowToCycle,
  rowToJournal,
  rowToRun,
  rowToVerified,
  str,
} from './rows.js';
import {
  type CycleDetail,
  type CycleSummary,
  clampLimit,
  clampOffset,
  type JournalPage,
  type JournalQuery,
  type ReadStore,
  type RunDetail,
  type RunPage,
  type RunQuery,
  type SpendWindow,
  type StoreStats,
  type TrendPoint,
} from './types.js';

/**
 * Postgres 读数库（`ReadStore` 的库实现）。
 *
 * 每个查询都带 `workspace` 过滤：一个 PG 服务多个项目是本设计的目标形态（NAS 上
 * "评测实验 + 线上工作区"共用一个库），而漏掉这个条件的查询在生产上表现为
 * "两个项目的报告混在一张表里"，不会报错。
 *
 * 分页与筛选**全部下推到 SQL**（不像文件后端那样全读再切片）：库存在的主要理由之一
 * 就是让"最近 20 次失败的运行"这种查询不必先把十年的报告读进内存。
 */
export class PgStore implements ReadStore {
  readonly backend = 'postgres' as const;
  constructor(
    private readonly client: PgClient,
    private readonly workspace: string,
  ) {}

  async runs(q: RunQuery): Promise<RunPage> {
    const limit = clampLimit(q.limit);
    const offset = clampOffset(q.offset);
    const like = q.q === undefined || q.q.trim() === '' ? null : `%${q.q.trim()}%`;
    // 列名显式列出，不用 `select *`：这张表的 `raw` 是一整份报告 JSON（平均十几 kB、
    // 体积九成在 TOAST 里），而列表只要摘要。`*` 会把 20 行的 raw 一起搬出来 ——
    // 实测列表 9.95 ms → 3.90 ms，占的是 I/O 不是 CPU。
    //
    // `count(*) over()` 决定了这条查询**绕不过全表**：窗口函数要在 limit 之前对每个
    // 候选行算一次，所以 `harness_eval_run_order` 帮不上它（3000 行实测仍是 Seq Scan
    // + top-N sort，3 ms）。不拆成「count + 分页」两条是因为 count 本身也是全表，
    // 拆了只多一次往返 —— 索引是给 trend() 与不带窗口的查询用的。
    const res = await rows(
      this.client,
      `select name, finished_at, ingested_at, agent, model, schema_version,
              total, passed, pass_rate, tokens, cost_usd, cost_known,
              route_accuracy, route_cases, assets_fingerprint, duration_ms,
              count(*) over() as total_count
         from harness_eval_run
        where workspace = $1
          and ($2::text is null or name ilike $2 or coalesce(agent, '') ilike $2 or coalesce(model, '') ilike $2)
          and ($3::boolean is not true or passed < total)
          and ($4::timestamptz is null or coalesce(finished_at, ingested_at) >= $4::timestamptz)
        order by coalesce(finished_at, ingested_at) desc, id desc
        limit $5 offset $6`,
      [this.workspace, like, q.onlyFailed === true, q.since ?? null, limit, offset],
    );
    const total =
      res.length > 0 ? (num((res[0] as { total_count?: unknown }).total_count) ?? 0) : 0;
    return { total, items: res.map(rowToRun), invalid: [] };
  }

  async run(name: string): Promise<RunDetail | null> {
    const head = await rows(
      this.client,
      `select id, name, finished_at, ingested_at, agent, model, schema_version,
              total, passed, pass_rate, tokens, cost_usd, cost_known,
              route_accuracy, route_cases, assets_fingerprint, cases_fingerprint,
              duration_ms, content_hash, raw_path, raw
         from harness_eval_run where workspace = $1 and name = $2`,
      [this.workspace, name],
    );
    const row = head[0];
    if (row === undefined) return null;
    const id = num((row as { id?: unknown }).id);
    const cases =
      id === null
        ? []
        : (
            await rows(
              this.client,
              `select name, passed, tokens, iterations, duration_ms, stop_reason, routed_to,
                      task, excerpt, trace_id, tool_calls, peak_context_tokens, compactions,
                      failures, skills, samples, passed_samples
                 from harness_eval_case where run_id = $1 order by name`,
              [id],
            )
          ).map(rowToCase);
    const rawPath = str((row as { raw_path?: unknown }).raw_path);
    return {
      ...rowToRun(row),
      cases,
      raw: (row as { raw?: unknown }).raw ?? null,
      ...(rawPath !== undefined ? { rawPath } : {}),
    };
  }

  async trend(limit: number): Promise<readonly TrendPoint[]> {
    const n = clampLimit(limit, 30);
    const res = await rows(
      this.client,
      `select name, finished_at, ingested_at, pass_rate, passed, total, tokens, cost_usd, cost_known
         from harness_eval_run
        where workspace = $1
        order by coalesce(finished_at, ingested_at) desc, id desc
        limit $2`,
      [this.workspace, n],
    );
    // SQL 里 desc 是为了"先取到最近 N 条"；图上要左旧右新，所以这里翻一次
    return res
      .map((r) => {
        const o = r as Record<string, unknown>;
        return {
          name: String(o.name ?? ''),
          finishedAt: iso(o.finished_at) ?? iso(o.ingested_at),
          passRate: num(o.pass_rate) ?? 0,
          passed: num(o.passed) ?? 0,
          total: num(o.total) ?? 0,
          tokens: num(o.tokens) ?? 0,
          costUsd: bool(o.cost_known) ? num(o.cost_usd) : null,
        };
      })
      .reverse();
  }

  async cycles(limit: number): Promise<readonly CycleSummary[]> {
    const n = clampLimit(limit, 50);
    // 同 runs()：`raw` 是整份 cycle JSON（NAS 上平均 18 kB/行），50 行的列表会把
    // 近 1 MB 的 TOAST 拉出来，而列表只画「哪一轮、验了几个、采纳了几个」。
    const res = await rows(
      this.client,
      `select c.cycle_id, c.at, c.dry_run, c.verified_count, c.accepted_count,
              c.tokens, c.cost_usd, c.shrink,
              coalesce(array_agg(distinct a.proposal_id) filter (where a.proposal_id is not null), '{}') as accepted_ids,
              coalesce(array_agg(distinct v.target) filter (where v.target is not null), '{}') as targets
         from harness_rsi_cycle c
         left join harness_rsi_accepted a on a.cycle_id = c.id
         left join harness_rsi_verified v on v.cycle_id = c.id
        where c.workspace = $1
        group by c.id
        order by c.at desc nulls last, c.time_ms desc nulls last, c.id desc
        limit $2`,
      [this.workspace, n],
    );
    return res.map(rowToCycle);
  }

  async cycle(id: string): Promise<CycleDetail | null> {
    // 详情页要 raw（"展开原始 JSON"），所以这里**保留**它 —— 单行，代价可接受；
    // 要区分的是"单行详情带 raw"与"列表带 raw"，后者才是浪费。
    const head = await rows(
      this.client,
      `select c.id, c.cycle_id, c.at, c.dry_run, c.verified_count, c.accepted_count,
              c.tokens, c.cost_usd, c.shrink, c.raw_path, c.raw,
              coalesce(array_agg(distinct a.proposal_id) filter (where a.proposal_id is not null), '{}') as accepted_ids,
              coalesce(array_agg(distinct v.target) filter (where v.target is not null), '{}') as targets
         from harness_rsi_cycle c
         left join harness_rsi_accepted a on a.cycle_id = c.id
         left join harness_rsi_verified v on v.cycle_id = c.id
        where c.workspace = $1 and c.cycle_id = $2
        group by c.id`,
      [this.workspace, id],
    );
    const row = head[0];
    if (row === undefined) return null;
    const cid = num((row as { id?: unknown }).id);
    const verified =
      cid === null
        ? []
        : (
            await rows(
              this.client,
              `select proposal_id, target, prediction, baseline_passed, baseline_total,
                      after_passed, after_total, adopted, gate_reason, patch
                 from harness_rsi_verified where cycle_id = $1 order by proposal_id`,
              [cid],
            )
          ).map(rowToVerified);
    const rawPath = str((row as { raw_path?: unknown }).raw_path);
    return {
      ...rowToCycle(row),
      verifiedDetail: verified,
      raw: (row as { raw?: unknown }).raw ?? null,
      ...(rawPath !== undefined ? { rawPath } : {}),
    };
  }

  async journal(q: JournalQuery): Promise<JournalPage> {
    const limit = clampLimit(q.limit);
    const offset = clampOffset(q.offset);
    const like = q.q === undefined || q.q.trim() === '' ? null : `%${q.q.trim()}%`;
    // 筛选条件只写一次、两处复用：列表与计数各写一份，就会出现
    // "筛出来 3 条、标题说 12 条"这种没人能解释的读数
    const filters = `workspace = $1
       and ($2::text is null or proposal_id ilike $2 or target ilike $2 or reason ilike $2)
       and ($3::text is null or kind = $3)
       and ($4::text is null or status = $4)`;
    const params: readonly unknown[] = [this.workspace, like, q.kind ?? null, q.status ?? null];
    const list = await rows(
      this.client,
      `select seq, at, proposal_id, kind, status, target, reason, blurb, ablated, reverted,
              assets_before, assets_after, before_text, after_text, payload
         from harness_rsi_journal
        where ${filters}
        order by seq desc, id desc
        limit $5 offset $6`,
      [...params, limit, offset],
    );
    const counts = await rows(
      this.client,
      `select count(*) as total,
              count(*) filter (where status = 'accepted') as accepted,
              count(*) filter (where status = 'rejected') as rejected
         from harness_rsi_journal where ${filters}`,
      params,
    );
    const c = (counts[0] ?? {}) as Record<string, unknown>;
    return {
      total: num(c.total) ?? 0,
      accepted: num(c.accepted) ?? 0,
      rejected: num(c.rejected) ?? 0,
      entries: list.map(rowToJournal),
    };
  }

  async spend(): Promise<SpendWindow | null> {
    const res = await rows(
      this.client,
      `select started_at, usd, tokens, runs from harness_rsi_spend
        where workspace = $1 order by started_at desc limit 1`,
      [this.workspace],
    );
    const row = res[0] as Record<string, unknown> | undefined;
    if (row === undefined) return null;
    const startedAt = iso(row.started_at);
    if (startedAt === null) return null;
    return {
      startedAt,
      usd: num(row.usd) ?? 0,
      tokens: num(row.tokens) ?? 0,
      runs: num(row.runs) ?? 0,
    };
  }

  async stats(): Promise<StoreStats> {
    const res = await rows(
      this.client,
      `select
         (select count(*) from harness_eval_run where workspace = $1) as runs,
         (select count(*) from harness_rsi_cycle where workspace = $1) as cycles,
         (select count(*) from harness_rsi_journal where workspace = $1) as journal,
         (select count(*) from harness_journal_live where workspace = $1) as live,
         (select coalesce(sum(pg_total_relation_size(c.oid)), 0)
            from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where c.relkind = 'r' and n.nspname = current_schema()
             and c.relname like 'harness\\_%') as bytes,
         (select coalesce(max(version), 0) from harness_migration) as schema_version`,
      [this.workspace],
    );
    const r = (res[0] ?? {}) as Record<string, unknown>;
    return {
      backend: 'postgres',
      runs: num(r.runs) ?? 0,
      cycles: num(r.cycles) ?? 0,
      journal: num(r.journal) ?? 0,
      liveAccepted: num(r.live) ?? 0,
      schemaVersion: num(r.schema_version),
      bytes: num(r.bytes),
      spend: await this.spend(),
    };
  }
}

async function rows(
  client: PgClient,
  sql: string,
  params?: readonly unknown[],
): Promise<unknown[]> {
  const res = await client.query(sql, params === undefined ? undefined : [...params]);
  return [...res.rows];
}
