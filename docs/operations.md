# 运维面：端点、HTTP 服务、代码补丁、边界

## 模型与端点

`harness.config.json` 写三段就够，完整可跑的工程见 [`../examples/starter/`](../examples/starter/)：

```json
{
  "model": "deepseek-flash",
  "endpoint": {
    "baseURL": "https://api.deepseek.com/anthropic",
    "apiKeyEnv": "DEEPSEEK_API_KEY"
  },
  "pricing": { "deepseek-flash": { "in": 0.3, "out": 1.2, "cacheRead": 0.147 } },
  "balance": { "warnBelowUsd": 0.5 }
}
```

- `endpoint.baseURL` 是 `ANTHROPIC_BASE_URL` 的配置化写法；`apiKeyEnv` 只写**变量名**，key 放 `.env`（真实环境变量优先于文件）。密钥永远不进配置文件 —— 那个会被提交。
- 声明了 `apiKeyEnv` 却没有 key ⇒ **开跑前**就报错（退出码 2），不花一轮 token 换一个 401。只拦真会调模型的命令（`run` / `eval` / `rsi` / `serve`），`lock` / `trace` / `report` 不受影响。
- 不给非 Anthropic 模型定价，成本读数是「未知」而**不是 0**：报告里不出现 `$`、回归门的成本判据退回 token、`rsi --max-cost` 不生效。`run` 会在结尾说清病因是「没定价」（配置能修）还是「端点没报计量」（换端点才能修）。
- `cacheRead` / `cacheWrite` 是相对 `in` 的**乘数**，不是绝对价：DeepSeek 缓存命中 $0.044 / 未命中输入 $0.30 ⇒ 写 `0.147`。
- **单价填 `peak` 价**。DeepSeek 分时计价（UTC 01:00–04:00、06:00–10:00 按 2 倍）。价格表的作用是给预算闸一个**上界**：填 off-peak 价会让高峰期估算偏低一半，闸静默超支；填 peak 价只会让闸提前一点点停。便宜时多估一笔，是这里最划算的误差。
- `balance` 让「真实扣了多少钱」有一个与单价无关的读数（`GET /user/balance`，端点是 DeepSeek 时自动识别）。它是**下界**——余额只有两位小数，小额花费读出来是 0 —— 所以它只上推 `costUsd`、不把 `costKnown` 改成 true。见 [`rsi.md`](./rsi.md) 的「未定价模型」一节。

## HTTP 面

`harness serve` 起三样东西：**执行入口**（给别的进程调这个 agent）、**只读看板**
（给人看报告、轮次、账本、谁在跑）和**操作台**（人类操作面：标注、跑任务、审批、
用例与资产编辑 —— 鉴权 + 审计 + 工作区锁），以及把标注 → 基线评测 → RSI → 审批 →
验证串成流水线的**在线闭环**（`#/loop`）。RSI 自己的写权限仍只在 CLI 与
`rsi --watch` 进程里。

```bash
curl -s localhost:8787/v1/run -H 'content-type: application/json' \
  -d '{"task":"看下这个 issue 该给谁"}' | jq .text
open http://127.0.0.1:8787/    # 只读看板
```

三道闸，缺省都是安全的那一侧：

| 配置               | 缺省    | 行为                                                                                        |
| ------------------ | ------- | ------------------------------------------------------------------------------------------- |
| `server.apiKeyEnv` | 不设    | 只接受**回环地址**。设了就必须带 `authorization: Bearer <该环境变量的值>`；变量为空拒绝启动 |
| `server.maxQueue`  | `8`     | 排队数（含在跑的那个）到上限返回 `429` + `retry-after: 1`                                   |
| `--timeout <ms>`   | 10 分钟 | 超时返回 `504`，但 trace 仍完整落盘                                                         |

```json
{ "server": { "apiKeyEnv": "HARNESS_API_KEY", "maxQueue": 8 } }
```

路径带 `/v1` 前缀；`/run` 是历史别名，行为完全一样。`GET /health` 不需要 key（探针要能打），返回 `{ ok, agent, assets, assetsOnDisk, assetDrift, uptimeMs, queued, maxQueue, auth }`。

`auth` 告诉你这台机器当前是 `key` 还是 `loopback`；`assetDrift` 告诉你**磁盘上的资产是否已经和进程里那份快照不一样了** —— RSI 采纳之后就是这种情况，此时进程跑的仍是旧资产，该重启。`assetDrift: null` 表示磁盘读不动（文件坏了/被删），这也得能看见：进程还活着，只是它手里的资产来源没了。

`/v1/run` 的超时**从真正开始执行算起**，不含排队时间。否则队列里有 8 个请求时，排在最后那个可能「还没跑就超时」，而它拿到的 504 会被读成「模型太慢」。

### 只读看板与只读 API

路由表的**单一来源**是 `src/server/routes.ts`，`GET /openapi.json` 由它生成 ——
文档与实现不会各说各话（判据 20 用「双向枚举 + 每条路由真的应答」验这件事）。

| 路径 | 内容 |
| --- | --- |
| `GET /` | 看板（静态壳：概览 / 报告 / 轮次 / 账本；零外链，断网可用） |
| `GET /assets/echarts.js` | 走势图用的 ECharts 子集，**自托管**（同源、ETag + gzip）。断网也不影响 |
| `GET /assets/app.js` | 看板客户端包（Preact + htm + 各视图），**自托管**（同源、ETag + gzip） |
| `GET /openapi.json` | 路由表自描述 |
| `GET /api/workspace` | 资产指纹与漂移、各目录条目数、worker 状态 |
| `GET /api/reports` | `.workspace/reports/*.json` 的摘要列表 + 读不动的文件与原因 |
| `GET /api/reports/:name` | 单份报告**原样**返回（报告是证据，不替它补字段） |
| `GET /api/rsi/cycles`、`/api/rsi/cycles/:id` | 轮次列表与单轮明细（明细不含宿主绝对路径） |
| `GET /api/rsi/journal?limit=50` | 账本尾部 |
| `GET /api/rsi/worker` | worker 的锁与心跳（谁在跑、还活着吗） |
| `GET /api/progress` | 在飞 / 排队 / 最近一次 run 的结果 |

只读路径仍然只有 GET：`POST /api/reports` 这类写方法一律 `405` + `allow: GET`。

### 操作台（人类操作面）

**RSI 仍不持有写权限**，也不允许 web 自动触发它写资产；新增的是一条**人类操作面**
的写路径：每个写口都声明权限点、写审计（`.workspace/audit/actions.jsonl`）、
需要时持工作区锁（与 `rsi --watch` / CLI 互斥，拿不到锁给 `409`），并把校验放在
写盘之前（失败不落半个文件）。

| 路径 | 权限点 | 作用 |
| --- | --- | --- |
| `POST /api/auth/login` / `/logout`、`GET /api/auth/session` | 公开 | token 换会话 cookie（`HttpOnly; SameSite=Strict`），返回 CSRF token；会话在内存，12 小时 TTL，重启即掉 |
| `GET/PUT /api/judge-gold` | `label` | 判官校准样本：逐条校验（rubric 必须在 `evals/` 内且可读、passes 布尔）+ 文件指纹乐观锁（不符 `409`）；随视图返回门槛（≥8 条 / 一致率 ≥0.85）与最近一份报告的读数 |
| `GET/POST /api/jobs`、`GET /api/jobs/:id`、`POST /api/jobs/:id/cancel` | `job` | `eval` / `rsi` / `regress` / `draft` / `benchmark` / `dataset` / `release` 任务（`eval` 与 `rsi` 可带 `remote` 覆盖项连远端跑；`release` 的 `action=publish|rollback` 见 `/api/releases`）：参数白名单校验（未知键 `400`）、与 `/v1/run` 共享串行队列与上限（满 `409`）、同类型不并发（进行中再提 `409`）、执行时持工作区锁、可取消（终态 `cancelled`）；记录落盘 `.workspace/jobs/<id>.json`（只存终态快照；重启时未完成的标 `failed` + `job.interrupted`，不自动续跑） |
| `GET/POST /api/benchmark`、`GET /api/benchmark/:id` | `job`（GET 同读侧） | 基准跑分（`#/benchmark`、`#/benchmark/:id`）：`GET /api/benchmark` 返回历史跑分与坏文件清单（`?limit=20`），`GET /api/benchmark/:id` 返回单条记录；记录落盘 `.workspace/benchmarks/<id>.json`，每臂标准报告落 `.workspace/reports/bench--<run>--<arm>.json`（可进报告页）；`POST` 发起 `benchmark` job（参数白名单 `models` / `agents` / `agent` / `only` / `repeat` / `concurrency` / `timeoutMs` / `retries` / `judge`，未知键 `400`；`judge` 只收模型名；arm 上限 12；多 agent 工程不给轴直接拒）；记录仍 `running` 但关联 job 已终态 / 不在内存时读侧降级报 `failed`（不改文件）；审计 `benchmark.start` |
| `GET/POST /api/datasets`、`GET/PUT /api/datasets/:name`、`POST /api/datasets/:name/runs`、`GET /api/datasets/:name/runs/:runId`、`PUT /api/datasets/:name/runs/:runId/labels`、`POST /api/datasets/:name/runs/:runId/harvest` | `case-edit`（源保存 / 回流）、`label`（标注）、`job`（发起采集） | 数据集（`#/datasets`、`#/datasets/:name`、`#/datasets/:name/runs/:runId`）：`GET /api/datasets` 返回源数据集摘要、无效目录与跨数据集最近采集（`?limit=20`）；`POST` 新建 / `PUT` 保存源资产（`evals/datasets/<name>/`：`task` / `rows` CSV 校验主键唯一与占位符列存在，保存带源指纹乐观锁，重复新建或指纹不符 `409`，不存在 `404`）；`POST .../runs` 发起 `dataset` job（参数白名单 `name` / `only` / `concurrency` / `timeoutMs` / `retries` / `agent`，未知键 `400`；`only` 空命中在任务内失败）；`GET .../runs/:runId` 返回采集记录与标注（含标注指纹）；`PUT .../labels` 保存人工标注（`changes: [{key, verdict: pass|fail|unlabeled, note?}]`，`fingerprint` 不符或行不在本次采集里 `409`）；`POST .../harvest` 把已标 fail 的行或 `keys` 指定的行回流成 `evals/<name>-<key>.md` 用例（不覆盖已有名，撞满 `409`）；采集记录落 `.workspace/datasets/<name>/runs/<runId>.json`、标注落 `.workspace/datasets/<name>/labels/<runId>.json`；记录仍 `running` 但关联 job 已终态 / 不在内存时读侧降级报 `failed`（不改文件）；审计 `dataset.create` / `dataset.save` / `dataset.start` / `dataset.label` / `dataset.harvest` |
| `POST /v1/traces`、`GET /api/traces`、`POST /api/traces/:id/harvest` | `job`（摄入）、读侧（列表）、`case-edit`（回流） | 数据飞轮入口：`POST /v1/traces` 收 OTLP/JSON（`resourceSpans` → 内部 `Trace` → 追加 `traces.jsonl`，内容指纹幂等，`.workspace/otlp/seen.json`；形状不对 `400`）；`GET /api/traces?limit=&status=ok\|error` 返回最近 trace 摘要（traceId / status / spans / toolCalls / tokens / costUsd / startedAt / promptVersion）；`POST /api/traces/:id/harvest` 需 `task`，生成 `evals/<name>.md`（`expect_ok: true`，撞名 `409`）；审计 `trace.ingest` / `trace.harvest` |
| `GET/POST /api/loop`、`GET /api/loop/:id`、`POST /api/loop/stop` | `job`（GET 同读侧） | 在线闭环（`#/loop`、`#/loop/:id`）：`GET /api/loop` 返回当前/历史运行与就绪度（判官校准、待批提案、最新报告、工作区锁）；`GET /api/loop/:id` 返回单条运行与本运行仍待批的提案（供详情页就地审批）；`POST` 启动一条编排流（基线评测 → RSI 轮次 → 待批则停下等审批 → 采纳后验证）；`POST /api/loop/stop` 中止活动闭环（终态 `cancelled`）；已有活动闭环或持有工作区锁给 `409` |
| `GET/POST /api/releases` | `job`（GET 同读侧） | 发布账本与发布任务（`#/loop` 内「发布账本」面板）：`GET /api/releases` 返回 `{releases, remote}` —— `releases` 是新在前的发布记录（`.workspace/rsi/releases.json`：`action` 为 `publish` / `canary` / `rollback`，带槽名 `variant`、`remoteUrl`、资产目标 → 正文 digest（与服务 trace `promptVersion` 同算法）、`proposalIds` / `proposalId`、回滚指向的 `previousReleaseId`、`note`；`?limit=`，坏文件 `rsi.bad_record`）；`remote` 是远端配置摘要 `{url, variant, allowStaging, prompts}`，没配 `remote` 段为 `null`；`POST` 提交 `release` job（白名单键 `action` / `remote` / `proposalId` / `reason`：`action=publish` 把当前资产推到远端槽，配了 `variant` 记 `canary`，必须带 `remote`；`action=rollback` 回滚最近一次采纳——先 `revertLast` 做指纹校验、再按需推回远端、记一条 `rollback`）；审计 `release.start` |
| `GET /api/approvals`、`POST /api/approvals/:id/accept`、`/reject` | `approve` | 待批提案（`rsi --require-approval`）：列表带当前指纹是否漂移；批准复用 CLI 的 `acceptManually` + 工作区锁并刷新服务进程资产快照；漂移后批准 `409` |
| `GET/POST/PUT /api/cases`、`/api/cases/preview`、`/api/cases/harvest`、`/api/cases/promote`、`GET/PUT /api/cases/:name` | `case-edit` | 用例与草稿：校验与行级 diff 预览不写盘；保存带指纹乐观锁；失败 trace 回流成用例（不覆盖已有名）；verified 草稿提升进留出集 |
| `GET/POST/PUT /api/assets`、`/api/assets/preview`、`GET/PUT /api/assets/:name` | `asset-edit` | agent / skill 正文：预览用完整资产发现校验（跨文件重名 / 缺描述 / 引用不存在的工具都拦）；保存带指纹乐观锁并刷新进程快照（`/health` 不再漂移） |
| `GET /api/audit` | `audit` | 审计日志尾（`?limit=`），坏行跳过并计数 |

角色与能力点在 `server.users` 里按用户名配置（`tokenEnv` 只写环境变量名，不写值；
配了却读不到值启动直接失败）：

| 角色 | 能力点 |
| --- | --- |
| `viewer` | 只读 |
| `annotator` | + 标注（`label`）、用例编辑（`case-edit`） |
| `operator` | + 资产编辑（`asset-edit`）、任务（`job`）、审计（`audit`） |
| `approver` | + 审批（`approve`） |

```json
{
  "server": {
    "users": [
      { "name": "ann", "role": "annotator", "tokenEnv": "HARNESS_TOKEN_ANN" },
      { "name": "ada", "role": "approver", "tokenEnv": "HARNESS_TOKEN_ADA" }
    ]
  }
}
```

未配 `server.users` 时仍兼容旧的单 key（`server.apiKeyEnv`）：它被当作 `legacy`
用户，角色 `approver`，Bearer 显式凭据不要求 CSRF。会话写操作（cookie 鉴权）必须
带登录时返回的 `x-csrf-token`，缺失或不对给 `403`。未登录调操作面接口给 `401`
（`/api/auth/login` 与 `/api/auth/session` 除外：后者未登录也回 `200` +
`authenticated:false`）。

鉴权口径与 `/v1/run` 一致：配了 `server.apiKeyEnv` / `server.users` 就必须带凭据
（读侧接受 Bearer 或会话 cookie）。**例外是 `/`、`/assets/*`、`/openapi.json`、
`/api/auth/login`、`/api/auth/session`** —— 静态壳与前两条入口不含工作区数据，
数据仍然要凭据。看板 UI 的「操作台」页签会按会话显示对应可用的操作。

生成报告给看板读：

```bash
harness eval --save          # 不给路径 ⇒ 写 .workspace/reports/<UTC 时间戳>.json
harness serve --port 8787
```

`--save` 带路径时仍按给的路径写，但**看板只读 `.workspace/reports/`** —— 想要「跑完就能在
页面里点开」，就别给路径。

#### 在线闭环（`#/loop`）

把「标注校准 → 基线评测 → RSI 轮次 → 人工审批 → 采纳后验证」串成一条服务端编排的流水线。
它**只是编排**：每一段仍是 `POST /api/jobs` 同一条队列里的 `eval` / `rsi` / `release`（自动回滚）job（同一条工作区锁、
同一份落盘记录），审批仍写进同一个 `.workspace/approvals/` 目录；闭环本身不直接写资产，
也不越过 `allowStaging`。看板主菜单收成五组（总览 / 在线闭环 / 证据 / 操作台 / 系统信息）：
「在线闭环」是主工作台，「证据」把评测报告 / 两份对比 / RSI 轮次 / 决策账本收成一个页签组；
报告、轮次、账本、审批卡片都带「所属闭环」回链，总览顶部有「下一步」动作条。

- **`#/loop` 与 `#/loop/:id`**：列表页展示当前运行（`awaiting_approval` 时直接内嵌待批提案卡片，
  可就地批准/拒绝，不再跳到操作台再回来）、就绪度、启动表单、历史（行可点进详情）。详情页是
  一条按轮分组的时间线：基线/验证阶段内嵌报告摘要与失败用例，RSI 阶段内嵌轮次采纳与门禁理由，
  待批阶段可原地审批；同样的待批卡片在操作台「审批」页也显示所属闭环。

- **流程**：先跑一次基线 `eval`（可关 `baseline:false`）→ 每轮一个 `rsi` job（`rounds:1`，
  透传 `requireApproval` / `knobs` / 剩余预算 `maxCostUsd`）→ 若产生新待批提案（`listPending`
  前后差集）则置 `awaiting_approval` 停下，等 `POST /api/approvals/:id/{accept,reject}`；
  全部处理完才继续，任一批准即算采纳 → 有采纳则再跑一次验证 `eval` 并算 `deltaPassRate`
  （对照上一份基线/验证报告）→ 进入下一轮。全部拒绝 ⇒ 停 `approval_rejected`。
  验证 `deltaPassRate < 0`（通过率下降）且 `autoRollback` 开（缺省 true）→ 调回滚步骤（一个 `release` job，
  `action=rollback`，带同一份 `remote`）→ 阶段 `rollback` 记 ok/failed，停 `rolled_back`（回滚失败停 `error`，不假装成功）。
- **参数**（`POST /api/loop`）：白名单键 `maxRounds`、`everySec`、`budgetUsd`、
  `requireApproval`、`knobs`、`verifyAfterAccept`、`baseline`，以及透传给 job 的
  `agent` / `timeoutMs` / `concurrency` / `retries` / `repeat` / `judge`、`remote`（远端覆盖项：`true` / `{}` /
  `"http://…"` / `{url?, world?, variant?, sync?}`，不连远端就省略或 `false`；给了 `variant` 即影子/金丝雀槽）、
  `autoRollback`（布尔，缺省 true）；未知键或非法值 `400 control.invalid`。缺省 `maxRounds` 不设 = 持续跑（每轮间隔 `everySec` 60s），给了
  `maxRounds` 则缺省 `everySec: 0`；`budgetUsd` 每轮前判定、剩余额作为本轮 `maxCostUsd`。
- **停止原因** `stopReason`：`max_rounds`（跑满轮数）、`budget`（预算耗尽）、`no_progress`
  （连续 2 轮无进展）、`no_failures` / `engineering_only` / `shrink_stalled`（RSI 自报）、
  `approval_rejected`（待批全被拒）、`rolled_back`（验证回归已自动回滚最近一次采纳）、
  `cancelled`（人点停止）、`server_closed`（服务关闭）、`error`（某步失败）、`interrupted`（重启发现遗留运行）。
- **持久化与重启**：当前与历史闭环运行落 `.workspace/platform/loop-runs/<id>.json`（每次阶段
  变化整份原子写）；任务记录落 `.workspace/jobs/<id>.json`。重启后两者历史都能读回，但
  `running` / `awaiting_approval` 的闭环与未完成任务都标 `interrupted` / `job.interrupted`
  且**不自动续跑** —— 正在等的人审、正在跑的模型调用都没了。闭环只在 `serve` 进程里活着。
- **互斥**：已有活动闭环 `409`；外部进程持有 `rsi --watch` / CLI 的工作区锁 `409`（文案带
  持锁命令与 pid）；服务关闭中拒绝启动。审计记 `loop.start`（带参数）与 `loop.stop`。
- **与「RSI 写权限不变」的关系**：闭环采纳仍要人批（`requireApproval`），批准走操作台的
  `acceptManually` 同一条路（闭环页内嵌审批也是同一个 `POST /api/approvals/:id/{accept,reject}`）；
  闭环自身不新增任何写资产的旁路。想完全不等人批可设 `requireApproval` 留空，但那就等价于让
  `rsi` 自动写 —— 仍受 `allowStaging` 与工作区锁约束。

## 代码补丁（L2）

L1 改的是提示词，能修的是「模型理解错了」。有些失败改提示词修不了 —— 缺一个工具、参数校验太松、循环里少判一个边界。这类改动落在 TS 里，所以有第二条通道：

```
补丁进来 → git worktree 沙箱里应用 + 跑验证命令 → 人看结果 → --yes 落盘 → git apply -R 回滚
```

四道门都是刚性的：

| 门                 | 为什么                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------ |
| 沙箱验证必须通过   | 主树里试错会把「验证失败」变成有代价的动作，而 RSI 的全部意义建立在试错零成本上            |
| 目标文件必须干净   | 工作区里有未提交改动时落盘，报错会说是「patch does not apply」，真正原因是「你有本地改动」 |
| 必须人工 `--yes`   | 改提示词坏了大不了回滚；改代码能弄坏构建本身。RSI 不该有这个权力                           |
| 回滚先验逐文件指纹 | 落盘后有人动过就拒绝自动回退 —— 反向应用跑一半是最坏的结果                                 |

**提案环节刻意不用 LLM**：本层只接受外部给的 diff（人或别的 agent 写的），负责验证、审批、留痕、回滚这四件真正需要机器纪律的事。让模型直接写 TS 的失败率远高于它写提示词，而一次坏补丁的代价大得多 —— 这个不对称决定了分工。

沙箱是 `git worktree`（缺省在 `.workspace/sandbox/`，用完即删）。**删不掉会出声**：`git worktree remove` 失败时 CLI 在 stderr 上给出原因与留下的路径，而不是静默 prune —— 静默的后果是验证每次都能跑、只有磁盘在慢慢少，没有任何一次失败可供发现。放在**仓库里面**是有意的：worktree 里没有 `node_modules`，而 Node/npm 解析依赖会沿目录上溯，放在仓库里才能找到主仓的依赖；搬到 `/tmp` 会让 `npm test` 以「模块找不到」失败，那是与补丁无关的假阴性。

配置（`harness.config.json`，都可省）：

```json
{ "code": { "verify": ["npm", "test"], "timeoutMs": 600000 } }
```

## 已知边界

- **L2 只做增量改**：不支持删除文件、重命名 / 复制、二进制补丁；路径必须是 git 的默认前缀（`a/`、`b/`），C 引号路径也不收 —— 后两条不是洁癖：`git apply -p1` 会剥掉**任意**首段，而账本只能按字面记，两者一分叉，干净检查与指纹查的就不是真正要写的那个文件。一个补丁只跑**一条**验证命令（多条请自己串成 `npm run verify`）。
- **L2 的提案不由 LLM 生成**：见上一节的理由。想接模型，把生成的 diff 喂给 `harness patch` —— 验证与回滚是现成的。
- **只支持 Anthropic 兼容端点**：`endpoint` 底下的实现仍是 `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY` 这条链路（agentia 的 `createOpenAIClient` 注入不进子循环，属上游边界）。`pricing` 里配一个 OpenAI 模型不会让它走 OpenAI 端点 —— 那只是价格表。
- **不做并行分支编排**：并行留给工具层（`maxToolConcurrency`）。两套并行的闸比没有闸更危险。
- **`suspended` 不在本层**：等审批 / 等时刻交给外层 run 的 `approvals`。图的检查点与 HITL 挂起是两种中断，混在一起会让「续跑」有两个互相不知道的状态源。
- **没有自己的预算账本**：累计成本靠外层 run 或宿主推进。
- **web 写入只走人类操作面**：只读看板与 `/api/*` 读路径全是 GET；写 `evals/`、assets、待批提案只能通过 CLI、`rsi --watch` 或操作台（`/api/cases`、`/api/assets`、`/api/judge-gold`、`/api/approvals`、`/api/jobs`、`/api/loop`、`/api/benchmark`、`/api/datasets`、`/api/releases`）—— 后者全部鉴权 + 审计 + 工作区锁，不会自动触发 RSI 写资产（在线闭环只是编排既有 job 与人审路径）。
- **超时与配额只管单进程**：请求串行、队列有上限、单请求有超时；没有跨进程调度与分布式限流。多副本请在前面加一层网关，或按副本数自行分摊。
- **评测默认不落 trace**：`harness eval --keep-traces` 才落盘，同时把 `traceId` 写进报告（失败用例会打印出来）。缺省不落是纪律 —— 评测反复跑会把 `traces.jsonl` 撑成垃圾场。
- **`.workspace/` 可整体删除**：`traces.jsonl`、`rsi/`（journal、cycles、proposals）、`evidence/`、`sandbox/` 全是运行时产物，删掉不影响下次运行。代价是丢掉审计历史 —— 预测对账、采纳记录、回归基准都从这里读，删了就只能从 git 里看资产改了什么。目前没有轮转策略，长期跑要自己看着点。
- **真模型验证**：`run` / `eval` 的实测数字见 [`../examples/starter/README.md`](../examples/starter/README.md)。`rsi` 的完整采纳（采集 → 归因 → 提案 → 验证 → 落盘）已在 2026-11-28 真跑通，5 次尝试 2 次采纳、用例通过率 1/3 → 3/3，数据见 [`rsi.md`](rsi.md#真机数据2026-11-28deepseek)。提示词质量、工具选择这类问题只有真模型答得了，本仓的脚本测试答不了；离线 e2e 覆盖的是 fetch / SSE / 重试 / 成本换算那一层。
- **没人替你排期**：`rsi --watch` 的锁、心跳、节流、四条停止条件都在进程里，但**触发**要自己挂 —— `launchd`（macOS）或 `cron`：

  ```ini
  # 每小时一次，跑到预算或没有失败样本就停；只用一条，别再套 supervisor（两个会互相抢锁）
  0 * * * *  cd /path/to/project && harness rsi --max-cost 0.5 --max-rounds 3 >> .workspace/rsi/cron.log 2>&1
  ```

  没有失败样本时它只花一遍基线的钱（约 $0.001）然后退出 0 —— 这是**正常状态**，不是没工作。
  `rsi --watch` 是常驻形态（自己管间隔与停止条件），适合放在一台常开的机器上；上面这条
  cron 适合「一天试几次」。

- **开跑前先体检**：`harness rsi doctor` 一条命令把「现在能不能跑」说完（锁、采纳中间态、
  远程候选残留、journal 可读性、轮次规模、留出集余量、预算窗口），有阻塞项时退出码 1。
  它不花一分钱、不需要模型凭据，适合放进 cron 的前一行：

  ```ini
  0 * * * *  cd /path/to/project && harness rsi doctor >/dev/null && harness rsi --max-cost 0.5 --max-rounds 3 >> .workspace/rsi/cron.log 2>&1
  ```

- **`--watch` 的预算跨重启**：累计花费落在 `.workspace/rsi/spend.json`，默认 24 小时滚动
  窗口。所以「被 OOM kill 后由 supervisor 拉起」不会把已经花掉的钱忘掉 —— 这一点在没有
  这个文件之前是不成立的（每个新进程都从 0 起算）。想立刻重置窗口，删掉那个文件即可：
  它只是一个计数器，不是审计依据。
- **`--watch` 抗单轮失败**：一轮抛错（网关 5xx、一条用例读不出来）不再让 worker 退出；
  退避 1s → 2s → 4s（上限 15 分钟），连续 3 次才停，`stopReason: 'error'` 且退出码 1。
  也就是说：**看到 1 就说明它真的跑不动了**，而不是「这一轮没采纳」。

## 开发与测试

```bash
npm run check        # 版本一致性 + typecheck + lint + test + build（CI 跑的就是这个）
npm test             # 单跑测试（自带覆盖率阈值）
npm run assets       # 重新打包看板静态资源：ECharts 子集 + 客户端包 app.min.js
npm run e2e:offline  # 真实 HTTP 客户端 + 本地假端点，含故障注入（需先 build）
npm run nightly      # 真模型三用例冒烟（要 DEEPSEEK_API_KEY；一次约 $0.006）
```

> **`npm run assets` 什么时候要跑**：改了 `scripts/build-echarts.mjs` 里登记的图表部件，
> 或改了 `src/server/page/client/` 下任意客户端源码时。两个产物
> `src/server/assets/echarts.min.js`、`src/server/assets/app.min.js` 都**入库**，因为
> 部署侧是 `npm ci --omit=dev` 后直接跑 `dist`，那里没有 esbuild。日常 `npm run build`
> 只做 `tsc` + 把 assets 拷进 `dist`（`scripts/copy-assets.mjs`）—— 漏了那一步的表现是
> 线上 `/assets/echarts.js` 或 `/assets/app.js` 404，看板停在载入骨架或写「图表库未加载」。

流程约定见 [`../CONTRIBUTING.md`](../CONTRIBUTING.md)，编码约定见 [`../AGENTS.md`](../AGENTS.md)。

### nightly：真模型冒烟只值三条用例

离线 e2e 验证的是**协议实现**，它用假端点，所以「DeepSeek 改了 `usage` 字段」「价格表过期」
「模型侧行为漂移」这三件事一件也测不到 —— 而它们恰好是线上才会炸的那类。

`scripts/nightly.mjs` 用真 key 跑 `examples/pipeline` 里三条最便宜的 train 用例（不含
holdout —— 留出集是 RSI 的验收资源，不该被冒烟消耗），断言六件事：跑到了 3 条、全过、
成本读数可用、成本在 `$0.05` 内、token 数正常、**隐含单价**在 `$0.1–$2.5 / 1M`。
最后一条是价格表过期的探测器：DeepSeek 分时计价，但单价不可能离开这个区间。

余额只提示不判定：一次冒烟约 `$0.007`，而余额保留两位小数、结算滞后约 20 秒，
硬断言只会制造假失败。

`.github/workflows/nightly.yml` 每天 UTC 18:00（北京 02:00，off-peak 价）跑一次。
**secret 没配时脚本打 `::warning::` 并退出 0**：一条永远红的 nightly 没人看，而一条
永远绿、从没真跑过的更危险 —— 那个 warning 就是用来把后者暴露出来的。

### 版本与发版

`package.json` 的版本与 `CHANGELOG.md` 最新版本节必须一致，这条检查在 `npm run check` 里
（`scripts/version.mjs`）。它防的是两种事后才发现的错：升了包版本没写 CHANGELOG（发布页
上是空的一节），或写了 `## [0.5.0]` 却没升包版本（发出去的还是旧版）。顺带检查版本号重复
与「最新应在最上」的排序 —— 手工合并分支时这两件最容易错。

```bash
npm run bump minor   # package.json 升版 + 把 CHANGELOG 的 [Unreleased] 落成 [x.y.z] - 日期
npm run check
npm publish
```

没用 changesets：这个仓只有一个包、一份手写 CHANGELOG，而 CHANGELOG 写的是「为什么这么改」
而不是「改了哪些 API」—— changesets 的核心价值（多包联动 + 从 fragments 拼 changelog）
在这里都不成立，装它只是多一个要维护的东西。

#### 什么算 breaking

`^0.x` 的区间包含**同一个 minor 内的所有 patch**，所以「改行为」与「改实现」必须分开算账：
后者随便发 patch，前者一发出去就会自动进别人的工程。三类算 breaking，一律走 minor（0.9.0）：

1. **加载期从「能跑」变「跑不起来」**。例：`tools` 里引用不存在的技能，0.8.1 之前是静默
   过滤，之后是拒载。变更本身对，但 `npm update` 就会踩到，而症状是工程起不来。
2. **判据变严或变松**。门、`gate()`、`isWorthAccepting`、留出集规则 —— 通过率会因此变化，
   历史报告不再可比。
3. **磁盘格式改变且老记录读不出来**。只加字段（读侧兼容）不算；改字段名、改语义算。

不算 breaking、可以发 patch 的：新增子命令 / 新增可选字段 / 修 bug（含「此前会静默错的
现在报错」—— 只要它发生在**操作期**而不是加载期，且错误文案说得清下一步）。

这条写在这里而不是只写在发版记录里：判断「算不算」每次都要现议，而现议的结论会漂。

### 离线 e2e：为什么有一条假端点

单元测试里的模型客户端全是注入的 `scriptedClient`，而线上走 `createAnthropicClient()` —— 两者之间隔着 fetch、SSE 拼装、重试退避、usage→成本换算。那层代码此前只能靠读代码相信。

`scripts/fake-anthropic.mjs` 说 Anthropic Messages 协议（含 SSE 与 `tool_use` 往返），`scripts/offline-e2e.mjs` 用它把这条路径放到真 HTTP 上跑，并顺手点掉几条只在异常分支上才走的路：`500` 退避重试、`429 + retry-after`、流被截断、用例超时、端点不报 usage。CI 里有这一步。

它跑出过一个真 bug：**端点不报 usage 时上游算出的 `costEstimate` 是 `0` 而不是 `undefined`** —— 模型在价格表里，于是「不知道花了多少」与「一分没花」是同一个数，预算闸与成本门一起静默失效。现在按 trace 里的 `usage.missing` 事件判定（词汇从 `@migor/agentia` import，有架构守卫拦字面量副本）。

### 工具链

Node ≥ 20、TypeScript 7（原生 `tsc`，与 `@migor/agentia` 同版本）、tsx 跑测试、biome 管 lint 与格式。类型检查是硬门，`strict` + `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes` 全开。

测试分八组：资产层、评测台与回归门、RSI 闭环（含真实 trace 归因）、多 agent 委派、CLI 与渲染端到端、配置与端点桥接（含价格表口径）、L2 代码补丁（沙箱 / 审批 / 回滚）、HTTP 面（含并发峰值必须为 1）。另有 `tests/architecture.test.ts` 守分层与文件体量 —— 分层写在文档里等于没有，能执行才算。`npm run e2e:offline` 是第九组：它不在 `npm test` 里，因为它要 `dist/` 且起子进程。
