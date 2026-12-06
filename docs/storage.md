# 存储设计：文件与数据库的分界

状态：**已实现**（0.5.1）。代码在 `src/store/`，运维命令是 `harness db`，部署形态见
[`docs/deploy.md`](./deploy.md)。本文的 §1–§4 是当时的判断依据，保留原样；§5 的 DDL 与
最终实现有四处偏差，写在 §5.2 的「实现差异」里 —— 文档跟着代码改，但不抹掉改的理由。

## 结论

分两类数据，两边分开处理：

| 类别 | 内容 | 归宿 | 理由 |
|---|---|---|---|
| **资产** | `skills/` `agents/` `evals/` 三件套 | **留在 Markdown 文件** | 它们是 RSI 改的对象，也是人 review 的对象。进库就失去 `git diff`、PR 评审、`revert` 即回滚 |
| **读数** | report / cycle / journal / spend / pending | **进数据库** | 机器写、机器读、要按多个维度查、要事务、要归档 |

数据库的角色分两步走，**现在只做第一步**：

1. **已落地（0.5.1）—— 索引库**。文件仍是真相，数据库是可重建的查询索引。文件坏了库能重建，库坏了文件能重建。
2. **0.8.0+ —— 真相迁库**（仅在真出现多副本/多机并发需求时）。本机单写者的场景下，文件作为真相有不可替代的好处：`cat`、`grep`、`git diff`、`rsync`，以及在 NAS 上直接看。

本文重点是把「为什么」和「schema 长什么样」写死，避免将来重开一轮讨论。

## 一、现状：七个存储面

| 路径 | 形态 | 写者 | 语义 |
|---|---|---|---|
| `.workspace/reports/*.json` | 一次评测一个文件 | `eval --save` | 证据原件，只增不改 |
| `.workspace/evals/history.jsonl` | append-only | `eval --save` | 历史索引，无界增长 |
| `.workspace/rsi/cycles/*.json` | 一轮一个文件 | `cycles.ts` | 原子写，`schema: 3` |
| `.workspace/rsi/journal.jsonl` | append-only + fsync | `accept.ts`、`code/apply.ts` | **RSI 唯一审计线索** |
| `.workspace/rsi/spend.json` | 单窗口覆盖写 | `spend-ledger.ts` | 预算窗口，24h 滚动 |
| `.workspace/rsi/pending.json` + `pending/` | 覆盖写 + 备份文件 | `pending.ts` | 崩溃安全带 |
| `.workspace/rsi/*.lock` | `O_CREAT\|O_EXCL` | `worker-lock.ts` | 单机进程互斥 |

写侧做得很扎实：`atomicWrite` 是 tmp + fsync + rename + fsync(dir)，`appendDurable` 是 `O_APPEND` + fsync，读侧坏记录一律炸而不静默跳过。**这些性质必须在换存储后仍然成立** —— 本文的 schema 设计是围绕保住它们做的，不是围绕"用上 SQL"做的。

## 二、先排除一个错误动机：性能

"文件不适合"最常见的理由是慢。实测不支持这个理由（M 系列 Mac，NVMe，与 harness 内部同形态的全读 + 全 `JSON.parse`）：

| 规模 | 数据量 | 耗时 |
|---|---|---|
| journal 100 条 | 147 KB | 0.3 ms |
| journal 1000 条 | 1.4 MB | 3.3 ms |
| journal 5000 条 | 7.2 MB | 13.4 ms |
| cycles 50 份 | — | 0.7 ms（14 µs/份） |
| cycles 200 份 | — | 2.1 ms（10 µs/份） |
| cycles 800 份 | — | 8.1 ms（10 µs/份） |

线性、常数很小。就算每天跑 20 轮 RSI，一年 7000 轮，全量扫也在 100 ms 量级 —— 而这条路径一天走不到几次。**看板每次请求全量重扫是刻意选择**（`reports.ts` 的注释写了理由：缓存会让人对着旧数字下结论），不是欠优化。

所以：**如果只有性能问题，就不该换。** 换的理由在下一节。

## 三、真正的痛点：四个

### 1. 我们已经在手写数据库要做的事

一次"远程验证采纳"跨越三个落盘动作，顺序有严格要求（不变量 7：历史先写、后改文件）：

```
写 pending.json + 备份原文件   →   改资产文件   →   写 journal 记录   →   删 pending
```

任何一步崩掉都会留下不一致状态，而 `pending.ts` 用一个**自制的 write-ahead 记录 + 幂等恢复**去兜。这份代码是对的、注释也是对的，但它本质是在**用手写代码模拟事务**。

数据库把这件事变成 `BEGIN … COMMIT`，并且不需要"恢复动作必须幂等"这种额外的正确性负担。这是我认为唯一真正值钱的动机。

### 2. 引用完整性靠字符串约定

`journal` 的 `proposalId`、`cycles/*.json` 的 `verified[].proposal.id`、`accepted[].id` 三者靠命名约定对齐。对不上的后果是账本里出现 `outcome: 'unverified'`（"没找到那次验证记录"）—— 这是一个**专门用来表达"引用断了"的状态值**。它能被表达出来是好事，但更好的做法是断不了。

### 3. 并发只有单机

`worker-lock.ts` 明确写了「刻意不做跨主机探测（SSH、租约）」。锁里记了 `host` 但发现是另一台机器时…… 现在只能靠人不并发。

只要工作区还是"本机一个目录"，这不是问题。一旦出现「NAS 上跑常驻 worker + 本地手动 `rsi accept`」，文件锁就失效了。数据库的行锁/事务能覆盖这个场景 —— 但**这也是本文要把真相迁库推迟的原因**：SQLite 解决不了跨机，PG 才能，而 PG 意味着运维成本。先别为一个还没出现的问题付这笔钱。

### 4. 无界增长，没有归档口径

`history.jsonl` 与 `reports/` 只增不减，没有 retention、没有归档命令。今天靠人记得删。数据库至少能给出 `delete where finished_at < ?` 和分区，而且**删除是可审计的动作**（能先 `select count(*)` 看看要删多少）。

## 四、什么必须留在文件里

`skills/` `agents/` `evals/` 三件套**不进数据库**，这条不是保守，是产品前提：

- **RSI 改的就是它们**。如果资产在库里，"采纳"变成 `update`，回滚变成 `update` 回去 —— 而 `git diff` 这一层证据整条消失。现在每次采纳都是一次可 review 的文本变更，`retired: true` 是**行内标记**而不是 `delete where`。
- **`discoverAssets().fingerprint` 是内容哈希**，它同时是看板的"这台机器跑的是哪一版资产"、`assetDrift` 判据、以及 `journal.assetsBefore/After` 的回滚校验基准。换成 DB 行版本号会让"同内容不同版本"的语义分叉。
- 不变量 1：`evals/` 与 `gate()` 不在 RSI 的可写范围内。文件目录结构本身就是那道边界的一部分。

一句话：**Markdown 在这里不是存储格式，是评审界面。** 换成数据库等于把评审界面拆掉。

## 五、Schema（SQLite 方言，PG 兼容）

### 5.1 三条设计原则

1. **事件不改写**。`rsi_journal` 只 `insert`，任何"回滚"都是插入一条新记录。表上不存在 `reverted_by` 这类需要 `update` 的列 —— 一旦允许 `update`，账本就不再是 append-only，不变量 7 名存实亡。
2. **索引可重建**。每张表都能从对应文件全量重放得到，因此「删库再从文件回填」是合法操作，并且是验证迁移正确性的手段。**落地形态是 `harness db sync`**（先迁移、再从工作区幂等回填，新增/更新/未变的计数会打出来）—— 文档早期写的 `db rebuild` 从未实现，别去找它；`db diff` 同理（对账改为 `db sync` 的「未变」计数 + `db status` 的记录数）。
3. **原始证据保留路径**。报告与轮次记录仍写文件，库里存摘要 + `raw_path`。库回答"哪几份要一起看"，文件回答"当时到底写了什么"。看板"不许替报告美化"这条判据因此不需要改。

### 5.2 DDL

> **这一节是 0.5.1 落地之前的提案稿，不是现在的库。** 实现时改了四处大的：表名统一加
> `harness_` 前缀、`meta` 换成 `harness_migration`、新增 `harness_workspace` 与
> `harness_rsi_spend`、若干列的类型也对不上（`cost_usd real` → `numeric(14,6)`、
> `patch_json text` → `patch jsonb`、`rsi_cycle_accepted` → `harness_rsi_accepted`）。
> 保留它是因为下面的「实现差异」四条正是**对着它**写的。
>
> **要看真实的表，读 [`schema.sql`](./schema.sql)** —— 那份由 `npm run db:ddl` 从
> `src/store/schema.ts` 的 `MIGRATIONS` 生成，并有断言逐列比对
> （`tests/store/ddl.test.ts`）与防落后检查（`db:ddl --check`，在 `npm run check` 里）。
> 它已在真 PG 18 上验过：建独立库灌一遍，`pg_dump --schema-only` 与生产库（迁移建的）
> 逐字节相同，只差 pg_dump 每次随机的 `\restrict` 会话令牌。做法见 `deploy.md`
> 「库表：迁移自动建」。

```sql
create table meta (
  key   text primary key,
  value text not null
);  -- schema_version / created_at / last_rebuild

-- ── 评测 ───────────────────────────────────────────────
create table eval_run (
  id                 integer primary key,
  finished_at        text    not null,
  agent              text    not null,
  model              text    not null,
  harness_version    text    not null,
  assets_fingerprint text    not null,
  cases_fingerprint  text,
  schema_version     integer not null,       -- 报告结构版本（现在的 1 / 2）
  total              integer not null,
  passed             integer not null,
  pass_rate          real    not null,
  tokens             integer not null,
  cost_usd           real,
  cost_known         integer not null,       -- 0/1：假端点不报计量，这一列区分「0 元」与「不知道」
  route_accuracy     real,
  route_cases        integer,
  raw_path           text    not null        -- .workspace/reports/*.json
);
create index eval_run_finished on eval_run(finished_at desc);
create index eval_run_assets   on eval_run(assets_fingerprint);

create table eval_case (
  run_id              integer not null references eval_run(id) on delete cascade,
  name                text    not null,
  passed              integer not null,
  tokens              integer not null,
  iterations          integer not null,
  peak_context_tokens integer,
  compactions         integer,
  tool_calls          integer,
  duration_ms         integer,
  stop_reason         text,
  routed_to           text,
  trace_id            text,
  excerpt             text,
  primary key (run_id, name)
);
create index eval_case_name on eval_case(name);

-- ── RSI 轮次 ───────────────────────────────────────────
create table rsi_cycle (
  id            integer primary key,
  cycle_id      text    not null unique,
  at            text,
  time_ms       integer not null,            -- at 优先、文件名兜底，排序用它
  dry_run       integer not null,
  schema_version integer not null,
  holdout_batch text,
  shrink        integer,
  raw_path      text    not null
);

create table rsi_verified (
  cycle_id        integer not null references rsi_cycle(id) on delete cascade,
  proposal_id     text    not null,
  target          text    not null,
  prediction      text,
  baseline_passed integer,
  baseline_total  integer,
  after_passed    integer,
  after_total     integer,
  adopted         integer not null,
  patch_json      text,
  primary key (cycle_id, proposal_id)
);
create index rsi_verified_proposal on rsi_verified(proposal_id);

create table rsi_cycle_accepted (
  cycle_id    integer not null references rsi_cycle(id) on delete cascade,
  proposal_id text    not null,
  target      text,
  primary key (cycle_id, proposal_id)
);

-- ── 账本（append-only，永不 update）────────────────────
create table rsi_journal (
  id               integer primary key,   -- 自增 = 落盘顺序，等价 jsonl 的行号
  at               integer not null,
  proposal_id      text    not null,
  kind             text    not null check (kind in ('asset','code')),
  status           text    not null check (status in ('accepted','rejected')),
  target           text    not null,
  reason           text    not null,
  prediction       text,
  manifest_json    text,
  evidence_json    text,
  settings_json    text,
  settings_before_json text,
  assets_before    text    not null,
  assets_after     text    not null,
  ablated          integer,
  reverted         integer,               -- 1 = 这条记录是「回滚动作」
  code_json        text
);
create index rsi_journal_proposal on rsi_journal(kind, proposal_id);
create index rsi_journal_at on rsi_journal(at desc);
```

#### 实现差异（0.5.1 落地时改的四处）

写代码时才暴露出来的问题，逐条记在这里，免得下一个人以为文档和代码有一份是错的：

1. **方言直接落 PG**。提案写"SQLite 方言，PG 兼容"，实现里没有 SQLite 分支：
   `timestamptz` / `bigint` / `jsonb` 一次写死。理由很实际 —— 唯一的目标是 PG，
   而"两套方言兼容"的成本落在每一次 DDL 修改上，收益是零（没人会拿 SQLite 跑看板）。
2. **`harness_rsi_cycle.time_ms bigint`**。轮次记录里 `at` 可能缺失（早期记录只有文件名
   里的时间戳），排序要一个兜底列。第一版写成 `integer` 直接溢出 —— PG 的 `integer`
   装不下毫秒时间戳，报的是 `value out of range for type integer`，而不是"字段太小"。
3. **`harness_eval_case` 多五列**：`task`（任务原文）、`failures text[]`（多处断言失败，
   以前只存一条 `failure`）、`skills text[]`、`samples` / `passed_samples`（`--repeat`
   下的采样口径）。理由是看板要能**下钻到"为什么挂"**，只存一段摘要等于逼人回去读文件。
4. **迁移逐条执行**（`src/store/sql-split.ts`）。整段 DDL 一次 `query()` 在 node-postgres
   上可以（simple query 协议），但 PGlite 等走 prepared statement 的驱动会拒绝
   （`cannot insert multiple commands into a prepared statement`）。逐条执行对两者都对，
   代价只是多几次往返 —— 迁移是一天一次的事，不是热路径。

模块分工（都在 `src/store/`）：`schema.ts` 迁移、`connect.ts` 连池/连单连接 + 迁移执行、
`pg.ts` 查询、`fs.ts` 文件后端（同一套 `ReadStore` 接口）、`normalize.ts` 把盘上的 JSON
整形成行、`ingest.ts` 回填、`rows.ts` 行 → 类型、`types.ts` 契约。

### 5.3 回滚语义：视图，不是列

`liveAccepted()` 的现语义是「`status='accepted'` 且不存在同 `kind` + 同 `proposalId` 的回滚记录」。在库里原样表达：

```sql
create view journal_live as
select j.*
from rsi_journal j
where j.status = 'accepted'
  and not exists (
    select 1 from rsi_journal r
    where r.reverted = 1
      and r.kind = j.kind
      and r.proposal_id = j.proposal_id
  );
```

**刻意不做的**：把它改成 `rsi_journal.revert_of references rsi_journal(id)`。外键更"数据库"，但它改变了语义 —— 现在的回滚记录**复用原 `proposalId`**，只靠 `reverted: true` 与 `(kind, proposalId)` 区分（`revert-note.ts` 的注释解释了为什么不能靠 status 区分）。改成行 ID 外键需要迁移全部历史记录，而收益只是"更好看"。等真有需求再作为显式 schema 升级做，别在第一次迁移里夹带。

### 5.4 其余三张

```sql
create table rsi_spend_window (
  id         integer primary key,
  started_at integer not null,   -- 窗口起点（毫秒），不是创建时刻
  usd        real    not null,
  tokens     integer not null,
  runs       integer not null
);

create table pending_stage (
  id          integer primary key,
  proposal_id text not null,
  target      text not null,
  file        text not null,
  backup      text not null,
  started_at  text not null
);
-- 迁移后这张表可以消失：它存在的唯一理由是「补事务」，而事务有了
```

`history.jsonl` 不单独建表 —— 它的字段是 `eval_run` 的子集，重复存一份只会分裂真相。

## 六、迁移路径：四步，每步可回退

> **这张表是 0.5 时期的计划稿，不是命令清单。** 落地时命令名改了：计划的 `db rebuild` 由
> `db sync` 承担（迁移 + 幂等回填），`db diff` 未实现（对账改成看 `db sync` 的「未变」计数）。
> 现有子命令只有 `status` / `migrate` / `sync` / `prune`（`src/cli/commands/db.ts`）。

| 步 | 动作 | 可回退性 |
|---|---|---|
| 0 | `src/store/` 抽接口（`putRun` / `putCycle` / `appendJournal` / `liveAccepted` / `query*`），文件实现照旧，**行为零变化** | 纯重构，测试不动 |
| 1 | 影子写：写文件的同时写库，读仍走文件。`harness db diff` 比对两边记录数/指纹 | 关掉开关即回到 0.5 行为 |
| 2 | 读切库：看板与 `ledger` / `regress` / `inspect` 的读路径改走库。`harness db rebuild` 从文件全量重建作为兜底 | 保留文件读实现，一个环境变量切回 |
| 3 | 文件降级为导出格式：仍写，仍可 `cat`，但不再是读路径 | 随时回 2 |

判据（每步必须同时成立）：

- 同一工作区在步 2 前后，`rsi ledger` 的**每一行**逐字相同；
- `harness db rebuild` 之后 `harness db diff` 为空；
- 看板在库被删掉时给出可执行的提示（"跑 rebuild"），而不是 500；
- **只读面仍然不写工作区**。SQLite 下的落地方式：看板用 `readonly: true` 打开，且**不在只读连接上执行 `pragma wal_checkpoint`**（它会写）。WAL 模式下只读打开需要 `-shm` 可读；判据是「看板不能创建任何文件」，必要时用 `?immutable=1` 打开并接受"看不到正在进行的写"。

## 七、明确不做

- **资产进库**（第四节）。这条如果被推翻，整个工具的定位跟着变，需要单独立项。
- **跨主机锁**。SQLite 给不了；PG 能给，但要先有真实的并发事故。
- **把报告全文塞进 `text` 列**。报告是证据，留在文件里，库只存摘要 + 路径。
- **从库里渲染看板 HTML 之外的任何东西**。导出、diff、PR 都走文件。

## 八、版本安排

| 版本 | 内容 | 是否破坏兼容 |
|---|---|---|
| 0.5.1（已落地） | `src/store/` 接口 + PG 后端 + `FileStore` 并存 + `harness db` | 否（不配 `store` 就完全走文件） |
| 0.6.0 | 读切库成为默认，文件保留为导出格式 | 否（`db sync` 是逃生门） |
| 0.7.0+ | 真相迁库 / `pending` 表退役 | 是，需要迁移命令 |

原计划这一坨放 0.6.0，最后压进了 patch。判据是**使用者会不会被迫处理**：`store` 是可选配置，
`store.urlEnv` 不配时 `openReadStore` 直接返回 `FileStore`（`src/store/index.ts`），既有部署
一行不改、行为不变 —— 那就不该占一个 minor。真正破坏性的那一步是「默认读库」，它才是 0.6.0。

## 附：怎么验证这份设计没跑偏

在动手之前，先回答三个问题；任何一个答不上来就说明设计还缺东西：

1. 把 `.workspace/reports/*.json` 全删掉、只留库，看板该显示什么？（答案：显示库里的摘要，但点开单份报告要明确说"原件已不在"而不是渲染一个空页）
2. journal 第 300 行被人手改坏，`liveAccepted` 该返回什么？（答案：抛错。库里同样 —— 校验放在写入侧，读侧不接受非法行）
3. 两个进程同时 `rsi accept`，SQLite 下的结果是什么？（答案：后到者拿 `SQLITE_BUSY` 并**明确报错退出**，不是静默等待；这与现在 worker-lock 的"抢不到就报错"一致）
