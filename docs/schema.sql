-- 读数库 DDL（PostgreSQL）—— 由 `npm run db:ddl` 从 `src/store/schema.ts` 生成。
--
-- **不要手改这个文件。** 它只是迁移的影子：改结构请追加一条迁移，再重新生成
-- （`npm run db:ddl`）。手改会让文件与迁移分叉，而分叉的表现是「某个查询在某些
-- 机器上少一列」—— 那是最难查的一类问题。
--
-- 表**不需要你手工建**：容器启动时 `db migrate` 会自动建（`docker/entrypoint.sh`
-- 第一步），所以正常部署到这里就够了。这份文件的用途是另外四件：
--
--   1. 审阅：一次看完库里有什么表、什么约束、什么索引，不用读 TypeScript；
--   2. 手工建库：托管环境只给 DDL、不让跑应用时，先照着建出来；
--   3. 授权：给只读账号 `grant select` 之前，得先知道表有哪些；
--   4. 比对：库里实际结构 vs 这份文件 = 「迁移跑全了没有」的答案。
--
-- 手工执行是安全的：每条语句都幂等（`if not exists` / `if exists` / `create or replace`），
-- 重复执行不改变结果。但执行完仍建议跑一次 `harness db migrate`，让它把
-- `harness_migration` 的记录补上 —— 否则下次启动会重跑一遍整段 SQL。幂等所以无害，
-- 只是白跑。
--
-- schema 版本：2（共 2 条迁移）
--
-- 方言只支持 PostgreSQL（没有 SQLite 分支）：`timestamptz` / `bigint` / `jsonb`
-- 一次写死。理由见 `docs/storage.md` §5.2「实现差异」。

-- migration 1: readings ═════════════════════════════════════════════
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

-- migration 2: index-shape ══════════════════════════════════════════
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
