/**
 * 读数库的 DDL 与迁移。
 *
 * 表名统一带 `harness_` 前缀而**不用独立 schema**：`create schema` 需要建库权限，
 * 而多数托管 PG（Neon/Supabase/RDS）给的默认角色只能在 `public` 里建表；此外
 * `search_path` 是**连接级**的，`Pool` 里每条语句可能落在不同连接上，靠
 * `SET search_path` 建立的前提在一个连接池里根本不成立。前缀是笨办法，但它不依赖
 * 任何连接状态。
 *
 * 三条与 PG 语义直接相关的取舍：
 *
 * ① **迁移不包 `BEGIN`**。`PgClient` 可能是连接池，连续两条语句不保证同一条连接，
 *    跨连接的"事务"是假的（`@migor/agentia-pg` 的 `schema.ts` 里踩过同一个坑）。
 *    所以这里走 `IF NOT EXISTS` + 对竞态码短退避重试：两个副本同时首启时，第二个
 *    会撞 `42P07`/`42710`，重试一次就过去了。
 *
 * ② **金额用 `numeric`，不用 `float8`**。成本是钱，浮点累加会出现"$0.10000000000000002"；
 *    读的时候在 SQL 里显式 `::float8`（见 `pg.ts`）—— 精度约束留在库里，转换只在出口。
 *
 * ③ **时间用 `timestamptz`，读出来一律转 ISO 串**。文件时代的报告里 `finishedAt` 是
 *    ISO 串、journal 的 `at` 是毫秒数，两个口径的差异曾经让"按时间排序"悄悄错位
 *    （见 `read/rsi.ts` 里比较器的注释）。库里统一成时刻，序列化只在边界做一次。
 */

/** 一条迁移。`version` 单调递增，执行过就记进 `harness_migration`，永不改已发布的 SQL */
export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

/**
 * 迁移清单。
 *
 * 改一条**已发布**的迁移是本文件里最危险的动作：已经跑过的库不会重跑它，于是老库与
 * 新库的 schema 悄悄分叉，而分叉的表现是"某个查询在某些机器上少一列"。要改结构，
 * 追加一条新的。
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'readings',
    sql: `
create table if not exists harness_migration (
  version    integer primary key,
  name       text not null,
  applied_at timestamptz not null default now()
);

-- ── 评测 ────────────────────────────────────────────────────────────
-- 一次 eval 一行。」name「 是报告文件名（工作区内唯一），」content_hash「 是整份报告
-- 的指纹：回填时用它跳过没变的文件，也是"这份报告进库之后被手改过"的唯一证据。
create table if not exists harness_eval_run (
  id                 bigserial primary key,
  workspace          text not null default 'default',
  name               text not null,
  finished_at        timestamptz,
  ingested_at        timestamptz not null default now(),
  agent              text,
  model              text,
  schema_version     integer not null default 1,
  total              integer not null,
  passed             integer not null,
  pass_rate          double precision not null,
  tokens             bigint not null default 0,
  cost_usd           numeric(14, 6),
  cost_known         boolean not null default false,
  route_accuracy     double precision,
  route_cases        integer,
  assets_fingerprint text,
  cases_fingerprint  text,
  duration_ms        bigint,
  content_hash       text not null,
  raw_path           text,
  raw                jsonb,
  unique (workspace, name)
);
create index if not exists harness_eval_run_time on harness_eval_run (workspace, finished_at desc nulls last);

-- 用例级明细。失败原因不单独建列：报告里的 」failure「 是一句人写的断言原文，
-- 拆成结构化字段就等于在库里维护第二套断言语法。
create table if not exists harness_eval_case (
  run_id             bigint not null references harness_eval_run (id) on delete cascade,
  name               text not null,
  passed             boolean not null,
  tokens             bigint not null default 0,
  iterations         integer not null default 0,
  peak_context_tokens integer,
  compactions        integer,
  tool_calls         integer,
  duration_ms        bigint,
  stop_reason        text,
  routed_to          text,
  trace_id           text,
  -- 任务原文：看板上"这条用例问的是什么"与 」harvest --from-report「 都靠它。
  -- 报告是它唯一的落盘处，所以库要跟着存一份，否则换台机器就查不到。
  task               text,
  excerpt            text,
  -- 断言失败原文（数组，不是拼接后的串）：一条用例可能同时挂多条断言，
  -- 拼成一个字符串会让"到底几条"变成要靠数分隔符才知道的事
  failures           jsonb,
  skills             jsonb,
  samples            integer,
  passed_samples     integer,
  primary key (run_id, name)
);
create index if not exists harness_eval_case_name on harness_eval_case (name);

-- ── RSI 轮次 ────────────────────────────────────────────────────────
create table if not exists harness_rsi_cycle (
  id              bigserial primary key,
  workspace       text not null default 'default',
  cycle_id        text not null,
  at              timestamptz,
  -- 毫秒时刻：老记录没有 at，只能从文件名反解；排序需要它兜底（bigint，不是 int）
  time_ms         bigint,
  dry_run         boolean not null default false,
  schema_version  integer not null default 1,
  holdout_batch   text,
  shrink          boolean,
  verified_count  integer not null default 0,
  accepted_count  integer not null default 0,
  tokens          bigint,
  cost_usd        numeric(14, 6),
  content_hash    text not null,
  raw_path        text,
  raw             jsonb,
  unique (workspace, cycle_id)
);
create index if not exists harness_rsi_cycle_time on harness_rsi_cycle (workspace, at desc nulls last);

create table if not exists harness_rsi_verified (
  cycle_id        bigint not null references harness_rsi_cycle (id) on delete cascade,
  proposal_id     text not null,
  target          text,
  prediction      text,
  baseline_passed integer,
  baseline_total  integer,
  after_passed    integer,
  after_total     integer,
  adopted         boolean not null default false,
  gate_reason     text,
  patch           jsonb,
  primary key (cycle_id, proposal_id)
);
create index if not exists harness_rsi_verified_proposal on harness_rsi_verified (proposal_id);

create table if not exists harness_rsi_accepted (
  cycle_id    bigint not null references harness_rsi_cycle (id) on delete cascade,
  proposal_id text not null,
  target      text,
  primary key (cycle_id, proposal_id)
);

-- ── 账本（append-only）──────────────────────────────────────────────
-- 」line_hash「 而不是自增号做幂等键：回填要对同一份 jsonl 反复执行，而行的物理顺序
-- 会随修复/截断变化，只有内容能当身份。」seq「 单独存，只为"按落盘顺序读"。
--
-- 这张表**没有 update 列**：回滚是插入一条 」reverted = true「 的新记录（与文件语义一致）。
-- 一旦给它加上 」reverted_by「 这种需要回写的列，append-only 就名存实亡。
create table if not exists harness_rsi_journal (
  id            bigserial primary key,
  workspace     text not null default 'default',
  seq           integer not null,
  at            timestamptz not null,
  proposal_id   text not null,
  kind          text not null check (kind in ('asset', 'code')),
  status        text not null check (status in ('accepted', 'rejected')),
  target        text not null,
  reason        text not null,
  blurb         text,
  ablated       boolean not null default false,
  reverted      boolean not null default false,
  assets_before text,
  assets_after  text,
  before_text   text,
  after_text    text,
  payload       jsonb,
  line_hash     text not null,
  unique (workspace, line_hash)
);
create index if not exists harness_rsi_journal_time on harness_rsi_journal (workspace, at desc);
create index if not exists harness_rsi_journal_proposal on harness_rsi_journal (kind, proposal_id);

-- 「当前生效的采纳」= 采纳且没有对应回滚记录。用视图而不是列，语义与
-- 」liveAccepted()「 逐字对齐；改它是 schema 变更，不是查询优化。
create or replace view harness_journal_live as
select j.*
from harness_rsi_journal j
where j.status = 'accepted'
  and not exists (
    select 1 from harness_rsi_journal r
    where r.reverted
      and r.kind = j.kind
      and r.workspace = j.workspace
      and r.proposal_id = j.proposal_id
  );

-- ── 预算窗口 ────────────────────────────────────────────────────────
-- 与文件时代的"单窗口覆盖写"不同，这里**追加**每个窗口：」rsi_spend.json「 只留最后
-- 一个窗口，于是"这周花了多少"永远问不出来。窗口身份是 started_at（滚动 24h 的
-- 起点），同一个窗口重复上报走 upsert。
create table if not exists harness_rsi_spend (
  id         bigserial primary key,
  workspace  text not null default 'default',
  started_at timestamptz not null,
  usd        numeric(14, 6) not null default 0,
  tokens     bigint not null default 0,
  runs       integer not null default 0,
  captured_at timestamptz not null default now(),
  unique (workspace, started_at)
);

-- ── 工作区登记 ──────────────────────────────────────────────────────
-- 一行一个工作区：看板要回答"这个库里有几个项目、各自最后活动在什么时候"。
create table if not exists harness_workspace (
  workspace    text primary key,
  root         text,
  app_name     text,
  schema_note  text,
  created_at   timestamptz not null default now(),
  last_sync_at timestamptz
);
`,
  },
  {
    version: 2,
    name: 'index-shape',
    sql: `
-- ── 索引与查询形状对齐 ──────────────────────────────────────────────
-- ① 两条索引只付写放大、不产生读收益：
--    harness_eval_case 的查询恒带 run_id（主键 (run_id, name) 的前缀已经覆盖）；
--    harness_rsi_verified 恒带 cycle_id（主键 (cycle_id, proposal_id) 同样的前缀）。
--    回填是对同一批文件反复 delete+insert，索引越多写放大越大。
drop index if exists harness_eval_case_name;
drop index if exists harness_rsi_verified_proposal;

-- ② 列表与趋势的排序键是 coalesce(finished_at, ingested_at)（老报告没有
--    finished_at，只能拿入库时刻兜底），而 (workspace, finished_at) 这个索引对
--    **表达式**无效 —— 于是每条查询都退化成全表 sort。换成表达式索引，与查询逐字
--    对齐；id 放在末位，让 order by 的同值兜底也能走索引。
drop index if exists harness_eval_run_time;
create index if not exists harness_eval_run_order
  on harness_eval_run (workspace, (coalesce(finished_at, ingested_at)) desc, id desc);
`,
  },
];

/** 迁移到最新版。返回实际执行了哪几条（空数组 = 已经是最新） */
export const SCHEMA_VERSION = MIGRATIONS.reduce((m, x) => Math.max(m, x.version), 0);
