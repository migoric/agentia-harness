# Changelog

本文件记录**行为变化**。内部重构不记 —— 需要看细节时读 git 历史。

格式：`## [版本] - 日期`，每条都说清「改了什么」与「为什么」。

## [Unreleased]

### 新增

- **候选搜索（`--search <n>`，1–6）：多候选反思扩池 + 同目标互补合并 + Pareto 选赢家。**
  缺省仍是 first-acceptable（第一条过门即赢家，其余不验）；开了搜索：
  1. `cycle/candidate-search.ts` `expandSearchPool` 避开已提目标逐条再要候选，直到 n 条
     或无新目标（简化轮不扩），每条照常记账；
  2. `verifyCandidates` 不再第一条通过就停，够格候选全收 `viable`；
  3. 同目标 ≥2 条够格候选按 `cycle/merge-proposal.ts` 保守三路合并（LCS diff，改动行不重叠
     才合并，重叠 / 同点插入 / frontmatter 同键异值 / 正文为空 / 超大正文都拒绝），合并候选作为
     普通 L1 提案验证与记账，被拒记 `合并候选被拒：…`，失败原因留在 `search.merge`；
  4. `cycle/pareto.ts` 按（通过率↑ / 成本↓）算非支配前沿并选赢家（通过率优先 → 同率成本低 →
     输入顺序；美元与 token 不可比则互不支配）；一轮仍只采纳一条。
  5. `CycleReport.search`（`CYCLE_SCHEMA` 8，只增字段读侧不迁移；缺席 = 没开搜索）记
     limit / verified / viable / front / winner / merge；CLI `--search`、`rsi` job 参数 `search`
     （白名单 + 1–6 校验）与 `--watch` 透传；`docs/cli.md`、`docs/rsi.md` 与 CLI 帮助同步。
- **线上发布闭环：发布账本 + 金丝雀 + 自动回滚。** 把「采纳 = 发布，且可回滚」做成可核对的动作：
  1. **发布账本** `.workspace/rsi/releases.json`（`rsi/accept/releases.ts`）：每次 `publish` / `canary` /
     `rollback` 记一条 —— 槽名、远端地址、资产目标 → 正文 digest（`bodyDigest`，与服务 trace
     `promptVersion` 同算法）、提案 / 周期 id、回滚指向的上一版；坏文件报 `rsi.bad_record`，不静默跳过。
  2. **`release` 任务**（`POST /api/releases`、`POST /api/jobs` kind=`release`；参数白名单 `action` /
     `remote` / `proposalId` / `reason`）：`publish` 把本地资产强推远端槽（映射文件已等于资产也照推，
     配了 `variant` 记 `canary`）；`rollback` 先 `revertLast`（指纹校验，采纳后被人手改过就拒）再按需推回
     远端（`RemoteStager.push` 新增 `force`），记一条 `rollback`。
  3. **远端装配**从 CLI 抽到 `rsi/verify/remote-session.ts`，`eval` / `rsi` / `release` job 与 CLI 共用；
     `eval` 连远端是只读（`needsStaging:false`，不受 `allowStaging` 门约束），`rsi` 写入仍过那道门。
     覆盖项 `remote` 归一化（`true` / `{}` / URL / `{url?, world?, variant?, sync?}`，未知键 `400`）。
  4. **Web 闭环**（`POST /api/loop`）：新增 `remote` 与 `autoRollback`（缺省 true）；采纳后验证
     `deltaPassRate < 0` 时自动跑 `release` 的 `rollback`，阶段 `rollback`，`stopReason: 'rolled_back'`；
     回滚失败落 `error`，不假装成功。新增 `GET/POST /api/releases` 与 `#/loop` 的「发布账本」面板
     （手动推送 / 回滚最近一次采纳）。
  5. **service 金丝雀**：`variants.<name>.percent`（1–100 整数）让没命中 `tenants` 前缀的租户按
     `FNV-1a(tenant) % 100` 稳定分桶、按顺序占区间；前缀优先，各变体之和 ≤ 100（超过启动期报错）。

- **统计可信度升级（RSI 判定链）：配对检验 + 业务域切片判据 + 多重比较校正。**
  1. `evals/gate/paired.ts`：以用例为配对单元的单侧符号翻转置换检验（≤14 对精确
     枚举、否则固定种子 Monte Carlo），`significance()` 判定改读 `decisionP`
     （配对优先，单条用例退回 Fisher 边际检验）；`gate` 与 `whyNotWorthAccepting`
     的理由用「配对精确检验 / 配对置换检验 / 单侧精确检验」标明口径。
  2. `evals/gate/slices.ts`：业务域切片退步判据 `slice_regression` —— 切片 ≥5 条
     （`sliceMinCases` 可调）、切片内配对检验显著、且过 Bonferroni 校正
     （`alpha / 可测切片数`）；`sliceGate: false` 可关。
  3. 多重比较：`runRounds({ rounds: N })` 每轮门槛 `alpha / N`；`rsi --watch` 第 k
     轮按 `alpha / k` 收紧（跨进程次序校正留作下一步）。
  4. `/api/overview` 带 `caseAudit`（与 `rsi case audit` 同源），总览在硬判据 <60%
     时给出「判据偏弱」提示并链接到用例页。
- **数据集（dataset）：行式样本资产 + 按行采集输出 + 人工标注 + 失败行回流成用例。**
  此前 benchmark 回答「谁更强」，但「一批行式样本逐条跑 agent 看输出、人工判对错、把失败样本
  沉淀成回归用例」这条闭环只能手工做。现在：
  1. **源资产 `evals/datasets/<name>/`**（`DATASET.md` + `rows.csv`，人写）：`parseDataset`
     校验三键白名单、`task` 占位符 `{{列}}` 必须在列里、行主键唯一；用例 frontmatter 写
     `dataset: <name>` 即按「模板 × 行」展开（与 variants 互斥、复用占位符语义），数据行
     变化进入 `caseSetFingerprint`；RSI 用例起草 / 校验对 dataset 模板同步兼容（草稿写
     `dataset:` 而不是把 CSV 路径写死）。`evals/dataset/` 子域在依赖序里与 `bench/` 同级。
  2. **采集 `dataset run`**：按行逐条执行 agent（每行独立 Runner），行级状态 `ok`（正常收尾）/
     `failed`（抛错 / 超时 / 收尾异常）/ `cancelled`，支持 `only` / `concurrency` / `timeoutMs` /
     `retries` 与取消；行级失败不拖垮整次，每跑完一行原子重写 `.workspace/datasets/<name>/runs/`；
     整次 `ok` 只表示采集完成 —— **不做断言**，答对没有由人工标注判定。
  3. **人工标注 + 回流**：`labels/<runId>.json` 存 pass/fail/unlabeled + 备注（整份替换 +
     指纹乐观锁，冲突 `409`）；失败行（或显式 `keys`）回流成 `evals/<name>-<key>.md`
     用例（`expect_ok: true` + 来源注释，只生成新名、绝不覆盖已有用例）。
  4. **CLI / API / web**：`harness dataset list | show <name> | run <name>`（参数/数据集错
     退出码 2 且先于凭据检查，全行失败退出码 1）；HTTP 面 8 条路由（列表 / 详情 / 新建 /
     保存 / 发起 `dataset` job / 运行详情 / 标注 / 回流，权限点 `case-edit` / `job` / `label`，
     审计 5 个动作，读侧对「running 但 job 已终态」降级报 failed）；看板新增 `#/datasets`
     （列表 + 新建 + 最近采集）、`#/datasets/:name`（行表 / 引用模板 / 发起采集 / 源资产
     编辑）、`#/datasets/:name/runs/:runId`（逐行输出 / 标注 / 回流 / 取消），总览加「样本集」入口。
- **基准跑分（benchmark）：同一套冻结用例上，多模型 × 多 agent 同台跑分。**
  此前只有单份 `eval` 报告与两份 `compare`，回答不了「同一套用例上这几个候选谁更强」。现在：
  1. **`evals/bench/` 子域**：`runBenchmark` 逐臂串行调 `runSuite`（判定口径一字不改），
     `models × agents` 笛卡尔积成 arm（≤12；多 agent 工程不给轴提前拒，省一轮钱）；
     每臂产一份标准报告 `.workspace/reports/bench--<run>--<arm>.json`，整份跑分原子写
     `.workspace/benchmarks/<id>.json`（每跑完一臂落一次，页面能看到中间态）。
  2. **榜单口径**：通过率降序 → 成本升序 → p95 升序；成本未知显「未知」不当 0；
     Wilson 95% 区间只在 `repeat ≥ 2` 时给；p50 / p95 / max 为用例级最近秩分位；按 tag 分片。
     `judge` 必须是显式模型名（所有 arm 共用同一判官，避免「各臂自评」把比较弄失真）。
  3. **CLI**：`harness benchmark --models a,b [--agents x,y] [--only ...] [--repeat 2]
     [--concurrency n] [--timeout ms] [--retries n] [--judge model] [--json]`；
     退出码 0 = 至少一臂跑成，1 = 全臂失败/取消，2 = 参数或工程配置错（先于凭据检查）。
  4. **API 与 web**：`GET /api/benchmark`、`GET /api/benchmark/:id`、`POST /api/benchmark`
     （`benchmark` job，走既有队列 / 锁 / 取消，审计 `benchmark.start`）；看板新增
     `#/benchmark`（最新榜 + 发起表单 + 历史）与 `#/benchmark/:id`（概览 / 跑分榜 /
     逐用例矩阵 / 按 tag 分片 / 参数与指纹，运行中 2 秒轮询、可就地取消）；总览「下一步」加「比一比」入口。
  5. **只读隔离与读侧降级**：`bench/` 在 `evals/` 里排在 `run/` 之上、`gate/` 之下（不碰否决权，
     不写资产）；记录停在 `running` 而关联 job 已终态 / 不在内存时，读侧降级报 `failed` 不改文件。
- **看板信息架构收拢：以「一条闭环」为主轴，不再按对象各做一座岛。**
  此前 8 个主菜单里 4 个（评测报告 / 两份对比 / RSI 轮次 / 决策账本）是同一条证据链按对象拆开的，
  审批要跳到操作台再跳回，报告/轮次/账本回不到闭环，总览只报数不给下一步。现在：
  1. **主菜单五组**：总览 / 在线闭环 / 证据 / 操作台 / 系统信息；`证据` 一项下四个页签
     （评测报告 → 两份对比 → RSI 轮次 → 决策账本），旧 hash 全部保留不变；命令面板里展开为四项。
  2. **闭环详情页 `#/loop/:id`**：新增 `GET /api/loop/:id`（返回 run 与本运行仍待批的提案），
     页面按轮分组展示时间线：基线/验证阶段内嵌报告摘要（通过率、成本、失败用例前 6 条），
     RSI 阶段内嵌轮次采纳与门禁理由，待批阶段直接内嵌审批卡片（与操作台同一组件、同一个
     `POST /api/approvals/:id/{accept,reject}`）；历史运行行可点进详情。
  3. **闭环页就地审批**：`awaiting_approval` 时在 `#/loop` 当前运行面板直接列出待批提案并
     批准/拒绝，不再跳到操作台再回来；操作台审批页同步显示每条待批「所属闭环」。
  4. **总览变任务中心**：顶部「下一步」动作条按就绪度列出此刻可点的动作（校准差几条 → 去标注；
     待批 n 条 → 就地在闭环里审批；闭环运行中/上一条结果 → 看时间线；最近评测有失败 → 看失败用例）。
  5. **反向回链**：报告详情、轮次详情带「所属闭环」徽标（从 `/api/loop` 反查引用它的运行）；
     账本条目借 `acceptedIds` + 闭环阶段反查「关联轮次 / 闭环」；操作台审批卡片带所属闭环链接。
- **在线闭环：把「标注校准 → 基线评测 → RSI 轮次 → 人工审批 → 采纳后验证」串成一条服务端编排的在线 RSI 平台。**
  此前操作台的六个写口各自独立：人得自己先跑基线、再提 rsi job、再盯着待批列表一条条批复、
  批完再手跑一次验证，串不起来也没有「一轮接一轮」的跑法。现在 `control/loop*.ts` 做一条编排流：
  1. **编排不越权**：每一段仍是 `JobManager` 里普通的 `eval` / `rsi` job（同一条串行队列 + 同一条
     工作区锁 + 同一份落盘记录），审批仍写进同一个 `.workspace/approvals/` 目录；闭环不直接写
     资产，也不绕过 `allowStaging`。`rsi` 每轮传 `rounds:1` / `requireApproval` / `knobs` /
     剩余预算 `maxCostUsd`，累计成本带 `costKnown`（eval 摘要新增该字段）。
  2. **一轮怎么走**：先跑一次基线 `eval` → 每轮 `rsi` job → 若 `listPending` 前后差集出现新待批
     则 `awaiting_approval` 停下，等 `POST /api/approvals/:id/{accept,reject}`（`approvalResolved`
     推进，全部处理才继续，任一批准即算采纳）→ 有采纳则跑验证 `eval` 并算 `deltaPassRate`
     （对照上一份基线/验证报告）→ 下一轮。全拒 ⇒ `approval_rejected`。
  3. **停止原因可解释**：`max_rounds` / `budget` / `no_progress`（连续 2 轮无进展）/
     `no_failures` / `engineering_only` / `shrink_stalled`（RSI 自报）/ `approval_rejected` /
     `cancelled` / `server_closed` / `error` / `interrupted`。`maxRounds` 缺省 = 持续跑
     （`everySec` 缺省 60s；给了轮数则缺省 0）；`budgetUsd` 每轮前判定。
  4. **接口与看板**：`GET/POST /api/loop`、`POST /api/loop/stop`（`job` 能力点，默认 `409` 拒绝
     已有活动闭环 / 工作区被 `rsi --watch` 或 CLI 持锁 / 服务关闭中）；`GET` 带就绪度
     （判官校准门槛、待批数、最新报告、worker 锁）；新增看板菜单与页面「在线闭环」`#/loop`
     （`views/loop.ts` + `loop-parts.ts`：当前运行 / 阶段流水带报告与轮次链接 / 就绪度 / 启动表单 /
     历史 / 停止按钮）。
  5. **落盘与重启语义**：任务记录落 `.workspace/jobs/<id>.json`（`job-store.ts`，只存终态快照，
     `JobManager.wait` 供编排等待）；闭环运行落 `.workspace/platform/loop-runs/<id>.json`
     （`loop-store.ts`，每次阶段变化整份原子写）。重启后历史都可读回，但未完成的任务与
     `running`/`awaiting_approval` 的闭环标 `job.interrupted` / `interrupted` 且**不自动续跑**；
     `serve` 关服时 `loop.close()` 中止活动闭环（`server_closed`）。审计新增 `loop.start`
     （带参数）与 `loop.stop`。
  6. **测试**：`tests/server/loop.test.ts`（假 steps 测参数校验、编排顺序、待批推进、全拒、预算闸、
     无进展、停止、互斥、重启恢复、关服）、`control-loop.test.ts`（HTTP 全流程 + 权限/CSRF/非法 body）、
     `control-job-store.test.ts`（job 落盘与重启标 interrupted）。
- **操作台：web 从只读看板升级为带鉴权 / 审计 / 工作区锁的人类操作面，RSI 写权限不变。**
  此前 `serve` 只读（D9，写工作区只在 CLI 与 `rsi --watch`），用户无法在页面上标注判官
  校准样本、跑 eval / rsi、批准待批提案或改用例与资产。现在补上 6 件事：
  1. **重新划边界**：RSI 仍不许自动写 `evals/` 与资产；新增的写路径都是人的操作，
     复用 CLI 同一批库函数（`acceptManually` / `runSuite` / `runRounds` / `saveCase` 校验），
     并统一走工作区锁（`withRsiLockAsync`，与 `rsi --watch` 互斥，冲突 409）。
  2. **人工标注** `GET/PUT /api/judge-gold`：列出 `evals/judge-gold.json` 样本与可用评分
     清单，逐条 yes/no 标记，指纹乐观锁防并发覆盖，随视图返回校准门槛（≥8 条 / 一致率
     ≥0.85）与最近一份带 `judgeCalibration` 报告的一致率。
  3. **执行任务** `POST /api/jobs`（eval / rsi / regress / draft）：参数白名单校验、
     强制 cost/token 上限、与 `/v1/run` 共用串行队列与上限（满 409）、同类型不并发、
     执行时持锁、可取消，`GET /api/jobs/:id` 看进度；记录落盘 `.workspace/jobs/`（重启后
     历史可查，未完成标 `job.interrupted`），报告/轮次/账本落盘。
  4. **审批与回流** `GET /api/approvals` + `POST /api/approvals/:id/{accept,reject}`：
     批准复用 `acceptManually` + 工作区锁，文件指纹漂移后拒绝覆盖（409），批准后刷新
     服务进程资产快照；用例面支持失败 trace 一键 `harvest` 与 verified 草稿 `promote`。
  5. **鉴权升级**：`server.users` 多用户 + 角色（viewer / annotator / operator / approver），
     会话 cookie（HttpOnly + SameSite=Strict，12h 内存会话）+ `x-csrf-token`；旧单 key
     兼容为 `legacy`（approver）；写审计落到 `.workspace/audit/actions.jsonl`（独立于
     RSI journal），写失败不改变业务结果但记 stderr。
  6. **用例与资产编辑**：列表 / 详情 / 校验与行级 diff 预览（不写盘）/ 保存（指纹乐观锁）；
     资产预览跑完整资产发现校验，保存后刷新进程快照；新增看板「操作台」页签（Preact +
     htm，`npm run assets` 重建客户端包），含登录、标注、任务、审批、用例、资产、审计。
- **判据 1 自动核对：影子期线上（已发布）摘要变了，这一轮直接作废。**
  影子租户的前提是「线上跑已发布、只有 `eval-*` 跑候选」，而那件事是**服务端**的保证；
  有三种配错会让候选被写进线上那份 —— 变体名不在服务端 `variants` 里（或服务 < 0.4.0）、
  变体的 `tenants` 前缀为空/通配、有人在同一个窗口手工改了线上。三种在客户端看起来
  一模一样，而且**都不报错**：`assertLive` 照样通过（它读的就是被写坏的那张表），
  症状只有「通过率涨了、账本写着已采纳」。
  现在：预检时（任何写之前）钉住**不带 `?variant=`** 的整表 digest，之后每次写入/还原后
  各核一次、采纳后的 push 与收工再各核一次，任一次不符即抛错并明说结论作废。
  两处刻意的选择：**比整张表**（新增/消失一个 agent 与改正文同等严重，单条 digest 上看不出来）；
  **核在每一次写之后**（只比轮次首尾等于只证明「两头一样」，中途改了再改回去照样满分）。
  没配 `remote.variant` 时这条判据不存在，也不多发一个请求。
  两处可复核的落点：`npm run e2e:variant` 真起一个 agentia-service 验**跨仓契约**
  （两仓各自的测试都只覆盖自己那一半，指纹算法或 `?variant=` 语义漂了，两边全绿）；
  `deploy/nas/verify-online.mjs` 在部署产物上验同一件事（容器里起个假服务，正常与
  「忽略 `?variant=`」两种模式各验一半 —— 只测一种时，删掉守卫或「永远抛错」都能满分）。
- **`remote.variant`：候选写进服务的变体槽，不再覆盖线上唯一那份提示词。**
  对应 service 侧新增的 `variants.<name>`（影子租户，`agentia-service@b1264cd`）。
  配了它之后，`rsi --remote` 的三条接线（写 / 核对 / 预检）都带 `?variant=<名字>`，
  于是**只有命中该变体租户前缀的请求**会跑候选，线上租户读到的仍是已发布那份 ——
  `docs/rsi-online.md` 里「整轮 RSI 期间线上不受影响」这条判据由此可成立。
  一个容易写错的地方已在测试里钉住：**预检要读变体那张表**，读成线上那份会要求
  「影子槽先等于候选」，而那是 stage 之后才成立的事 ⇒ 每轮都误报「候选没生效」。
  `allowStaging` 仍然要开：变体隔离是服务端的保证，harness 不假设它配对了
  （前缀写错会把线上悄悄切到候选），所以「在别人机器上写东西」还是要有一次签字。
- **四条「可复核」的口子**（对应吕明《「RSI」递归之桥的第一性原理》里四座桥的最低成本
  可执行版本）。它们都**不调模型、花费为零**，因此能在部署产物上反复重跑：
  1. `rsi probe`：七条固定语料直接喂 `gate` + `whyNotWorthAccepting`，只比 accept/reject。
     其中**两条必须放行** —— 没有对照的实现「什么都拒」也能满分，而那是闭环最坏的退化。
     语料来自真机事故（噪声连采纳、留出集背答案、路由塌陷、无变化的 `ok`、成本回归）。
  2. **可归因率成为第五条采纳依据**：只让「两次都失败」的同一批用例从「定位不到病根」
     变成「定位得到」，也算收益。此前四条收益全要当期兑现，于是这类改动永远被拒
     （`rsi-triage` 上靠 alternate 才摸回正确目标，白烧一轮）。四条判据之一要求引用的
     病根行必须在**基线正文**里原本就存在，堵「补丁自己写一句复述旧错」。
  3. `rsi evidence`：把跨工程、预算各异的轮次排成同一张表。三条口径是它的全部诚实：
     翻转只算采纳的那一条、比值只取 `costKnown` 的轮次、没有美元读数写 `~` 而不写 0.00。
  4. `rsi case audit`：按用例里最硬的断言分级（环境观测 > 可执行观测 > 软判据 > 只判没崩），
     硬判据占比 < 60% 直接退出 1 并明说「这时候的通过率不能当判据用」。首次盘点：十一个
     陌生工程里九个 100% 硬，`examples/rsi-knobs` 6/12，`pipeline` / `starter` 0%。
- **`CYCLE_SCHEMA` 6 → 7**：轮记录新增可选 `attribution`（只增字段，读侧不迁移）。
  采纳时把「2/3 → 3/3」写进 journal 的理由后缀 —— 否则回看一条「无变化」的采纳，
  它与误采纳长得一模一样。

### 变更

- **看板细节收尾：下一步面板改行式栅格、侧栏页脚提亮、表单标签缩短。** 「下一步」由
  标签 + 说明 + 按钮的行内流改为三列栅格（标签 76px / 说明占满 / 按钮右对齐，窄屏
  ≤640px 叠成单列）并把各条文案压短；侧栏页脚正文 11px + muted、后端与启动行 dim，
  「只读看板 · 写操作走操作台」替代含糊的「只读看板 · 操作台」；在线闭环表单标签改为
  短标题（细节移进 `title`），操作台「输出文本」默认 3 行。
- **看板视觉重做：从暗色「AI 仪表盘」收成「工程台账 / 印刷仪表」。** 暖灰纸墨双主题
  （暗 = 碳黑、亮 = 暖纸）+ 单一朱砂强调色；去掉紫蓝渐变 Logo、径向光晕、毛玻璃与
  彩色实底胶囊，改为细线分隔、2–4px 小圆角、衬线标题 + 等宽读数。读数卡连成一条
  栅格（不再是浮起卡片），状态标签改描边淡底，表头/标签回归中性，图表线用独立钢蓝
  `--chart`；表单控件（含复选框）同步主题化，去掉原生蓝；壳的 favicon 与首屏骨架
  同步（`page/style.ts`、`page/client/chart.ts`、`page/shell.ts`、`app.min.js`）。
- **看板前端改用 Preact + htm，重做版式与样式。** 原先 9 个 `page/*.ts` 把 HTML 与
  客户端脚本拼在 TS 模板字面量里（手写 DOM、`el()`/`clear()`/`appendChild`，还立了
  「不许出现反引号」「正则反斜杠要写两条」这类守卫）。现在客户端是
  `src/server/page/client/` 下的真正 TS 模块（视图按文件拆分），由
  `scripts/build-app.mjs` 打成单个自托管脚本 `src/server/assets/app.min.js`（约 67 KB，
  gzip 24 KB；Preact + htm 全打进包里，仍然零外链），走与 ECharts 同一套 ETag +
  gzip + 304 的独立请求。壳 `page/shell.ts` 只留样式、首屏骨架与两个脚本引用。
  视图/交互口径不变：hash 路由、⌘K 跳转面板、搜索、20 秒自动刷新（仅列表/概览）、
  亮暗主题（存 localStorage）、报告逐条用例展开与只看失败、复制 trace/命令、
  401 时提示填 key（key 仍只进 sessionStorage）。同时重做配色、卡片与面板层次、
  表格/状态标记/滚动条与移动端布局；图表改由组件自己在 mount/unmount 时
  init/dispose，不再需要渲染后全局扫 DOM。
  测试侧：`board-cases-view.test.ts` 改为 `preact-render-to-string` 渲染断言；
  `web.test.ts` 的通过率口径改为直接单测 `format.ts`，表格 class 与静态资源断言
  改为针对组件与 `/assets/app.js`；路由表新增公开的 `GET /assets/app.js`。

## [0.11.4] - 2026-12-07

### 修正

- **归因不再被「枚举可用值」的那一行打瞎。** `blame.ts` 取的是「正文里第一个含实际值的
  行」，而清单式提示词的第一行常常是枚举：`你给工单定优先级，只有四档：P0 / P1 / P2 / P3。`
  —— 它同时含实际值与期望值，于是被判成「同一句把两条路都写了」，**整份资产**被放过，
  归因返回空。后果不是报错而是走错路：`omission`（该做没做）的例外随即接管，把主 agent
  提到第一，提案先改转发者。
  真机代价可量化（2026-12-06，`examples/rsi-triage`，3 条用例 ×3 次采样）：修前第一个
  提案改 `agent:main`，门判 BLOCK（通过率 +0.0pt、token +11.8%），靠「首选被否换目标」
  才摸回 `agent:triage` —— 白烧一整轮候选；修后同一份资产上第一个提案就落在分诊员，
  理由行直接引用那句说反的规则，一轮 PASS（+66.7pt）并被采纳。
  改法是**跳过这一行、继续往下找**，不再整份作废：枚举与「一句话写清条件分支」
  （`首选 X；X 缺货才用 Y`）在这一步是同一形状，都跳过即可 —— 前者下面还有规则行可指，
  后者本来就不该指认（整份资产没有哪一句说反了）。`tests/rsi/blame.test.ts` 钉了两个
  方向：正文有规则行时照样指认并引用到规则行；只有枚举行时不硬凑指认。
- **回归监测改用同一把尺子。** `rsi regress` 此前自己抄了一遍「哪三个收尾原因算没
  跑成」，并直接读报告里的 `passed` 判退步 —— 而那个布尔按**发起过的**采样算。
  `--repeat > 1` 时两者分叉，两个方向都会误判：
  ① 一条「3 次采样 1 过 2 崩」的用例被记成退步，`--revert` 于是回滚一条并没有被改坏
  的采纳（两次是端点超时，它根本没交出结果）；
  ② 反过来，「每条用例都抖了一下」（2 过 1 中断）会让旧的「全崩」判据命中 —— 用例级
  `stopReason` 记的是**代表样本**（失败优先那次）的收尾原因，于是五条这样的用例拼出
  「所有用例都没跑起来」，监测抛 `rsi.no_baseline`，而那批跑分其实交出了 2/3 的读数。
  现在：「过了」用 `passedValid`、「没有读数」用 `unmeasuredOf`，与回归门 / Fisher
  分母 / 归因同一份判据，部分崩掉的采样不进 `regressed`；「全都没跑起来」按**有效
  采样为 0** 判。单次采样（默认）下的端点故障行为不变 —— 那时 `passed` 与
  `passedValid` 恰好等价。
- **停止原因清单收成一份。** 三个读者（门的 `brokenSamples`、抖动账本的 `INFRA_STOP`、
  回归监测）此前各抄了一份 `['error','threw','timeout']`。现在都取
  `run/trace/stop-reason.ts` 的 `BROKEN_STOP_REASONS` —— 抄的那份不会报错，只会在
  清单加成员时静默漏掉，而漏掉的那条会把环境故障当成资产缺陷。
- **门自己拒掉的提案不再算 `dropped`。** 账本把「兑现了预测但没落盘」记成 `dropped`
  （该采纳却没采纳），可原来的判据只看「`realized` 且状态是 rejected」，分不清
  **门放行后被预算/单变量拦下** 与 **门自己判它回归**。后者即使修好了预测里那条，
  方向也不纯对 —— 修好 A 的同时打坏了 B。而 `lessonsOf` 只取 `not_realized` /
  `reverted`，于是这类最该记住的教训被静默排除。真机证据：`rsi-warehouse` 连续
  5 轮提案都是「改 `supplier_policy` 修好 `wh01-restock`、同时打坏
  `hold03-xinyuan-same-day`」，账本全记 `dropped`，教训清单一条没拿到，下一轮照旧
  再提一次。现在门拒（`gate.ok === false`）一律归 `not_realized`；
  老记录缺 `gate.ok` 按放行算（与 `holdoutOk` 同一写法），不改宽历史读数。
- **预算闸关得早，记录却写成「没有失败样本」。** 闸原来在归因之前：基线一跑完就
  判超没超，超了直接写一份 `modes: []` 的空轮记录。于是同一次运行的记录与收尾
  行互相打脸（「没有失败样本，无需改进」vs「提前结束：预算用完」），更实际的是
  `mode-history.ts` 把 `modes: []` 读成「那一轮绿过」并据此**截断**连续失败计数 ——
  一次有 2 条失败的轮次在历史上变成了干净轮。归因是纯函数、不调模型、不花钱，闸
  挪到它之后：超预算仍然不提案，但记录里留着这一轮真实挂掉的模式。
- **手写提案被门拒时不留任何记录。** `rsi accept --from` 在 `gate.ok=false` 处直接
  `return 1`：cycle、journal、账本三处都没有这条尝试，于是「门拒的提案要变成教训」
  只对自动路径成立 —— 人手动试十条错方向，下一轮提案器一条都学不到。现在四种拒绝
  （门拒 / 没变好 / 留出集不可用 / 留出集不通过）都写一份轮次记录，账本据此判
  `not_realized`；同时手写轮次的 `modes` 不再写空数组，改用与自动路径同一套归因
  （否则每一条手工采纳也会把连续失败计数截断）。
- **手写提案路径的三处缺口补上。** 三处都只存在于 `rsi accept --from`：
  ① `patch.before` 要到跑完全量基线才判，真机上「多一个前导空行」白烧了 16 分钟与一整
  轮评测钱 —— 现在 `rsi propose --from` 登记时就判，并报出第几个字符起不同、两侧片段；
  ② 留出集被否决时不写消耗账，同一批能被同一族提案反复撞，而那是分批要挡的「免费重复
  抽样」—— 改成先记账、再判值不值；
  ③ 留出集基线没跟着批次收窄：分批取一组用例去跑，却拿整份留出集基线比，必然撞
  `case_set_changed` —— 分批留出集在手工路径上**永远过不了**，自动路径一直是对的。
  回流结论（`withPromotion`）也收成一份，两条路径共用，否则一处说「已把这 N 条转成
  train」，另一处不说。
- **回归监测的基准补上「候选没跑到」的用例。** 采纳那轮候选只跑 train 加一批留出集，
  其余批次不进候选报告，采纳一落地就永久退出监测 —— `rsi-warehouse` 的实测形状是
  18 条里只看得到 5 条 train 加 2~4 条留出，剩下 9~11 条既往不咎，`hold01`、`hold04`
  变红时报的却是「没有回归」。基准改成「候选实测通过 + 改前基线通过但候选没跑到」，
  **候选优先**（候选跑过的一律以候选为准，不拿基线翻案）；证据强度分开交出：
  `Regression.basis` 标 `candidate` / `baseline`，`RegressReport.inherited` 单列后者，
  CLI 会说「其中 N 条候选没跑到，基准取改前基线」—— 免得人把这十几条都当成实测过。
  真机的覆盖从 9 条变成 18 条。
- **推断级的回归不再自动回滚。** 上一条让基准含了「候选没跑到、取自改前基线」的用例，
  而 `--revert` 的判据没跟着动：那条用例变红也能回滚上一次采纳。现在分成两件事 ——
  **报**（有真回归就退出码 1）与**动手**（只认候选实测过又变红的）。推断级的打一句
  「没有回滚：只有『基准为改前基线』的回归（…），回滚与否得人看」，资产不动，JSON 多
  一个 `revertSkipped`。判据收在 `revertPlan`，`bad` 与回滚共用同一份「真回归」。
- **L2 的删除补丁改成「解析期就拒」。** `AGENTS.md` 一直写着「删除文件在 `parsePatch`
  一律拒绝」，而实现里 `parsePatch` 放行、真正的拒绝在 `apply.ts` 取 after 指纹时 ——
  那时 `git apply` **已经把主树文件删掉了**，journal 没写、没有回滚路径；人要走完一整轮
  沙箱验证，才在最后一步看到一句「本层不支持删除文件」，而文件已经不在。现在
  `parsePatch` 拒 `+++ /dev/null`，`applyCodePatch` 落盘前用**同一个解析器**再核一次
  （库调用方可以绕过 CLI 手工拼 `CodePatch`），两处共用 `assertNoDeletion` 一句文案。
- **补丁路径与 `git apply` 实际写的路径不再分叉。** `files` 清单只剥 `a/`·`b/` 前缀，
  而 `git apply` 缺省 `-p1` 剥**任意**首段：`diff -ru old/ new/` 的原生输出
  （`--- old/x.ts`）会被 git 写成 `x.ts`，于是干净检查与前后指纹查的是另一个文件。
  实测形状：主树文件被改了、账本里什么都没有，报错还说「补丁删除了 new/calc.ts」——
  错误信息把人指向错的文件。现在路径必须是 `a/` / `b/` 前缀（别的写法在解析期拒，
  并说清怎么改），重命名 / 复制（路径不同或 `rename from` 头）也前置拒绝，C 引号路径
  直接拒（本层不解引号）。落盘前还多一道「`files` 清单 = 补丁头」的比对。
- **验证结果绑在它验的那个 diff 上。** `CodeVerify` 此前只是一句「跑过了、退出码 0」，
  与它验的补丁之间没有任何绑定 —— 拿 A 的 PASS 给 B 落盘在结构上是合法的：沙箱里跑的是
  A，落到主树的却是 B，而门看的是 `ok`、不是「验了什么」。现在 `verifyInSandbox` 在结果里
  记 `diffHash`（`fingerprint(patch.diff)`），`applyCodePatch` 落盘前核对，不符即拒并给出
  两侧指纹前缀。缺席（老 journal 记录、库调用方手工拼的 `CodeVerify`）不拒 —— 那种落盘
  已由 `approved` 那一道人负责，凭空要求旧结构里没有的字段只会诱使调用方塞假值。
- **沙箱清理失败不再静默。** `verifyInSandbox` 的收尾是一串 `catch(() => undefined)`：
  `git worktree remove` 失败就 prune，prune 再失败也咽掉。后果分三层，一层比一层难查 ——
  沙箱目录留在 `.workspace/sandbox/p-xxxx` 占空间、`.git/worktrees` 里多一条幽灵记录、
  而**下一次验证照样能跑**（名字带随机后缀，不撞名），于是没有任何一次失败，只有磁盘慢慢
  变少。清理是「本该发生但没发生」的事，没有观察者就等于没写。现在失败原因进
  `SandboxResult.cleanup`（不抛：清理失败不该把已经跑完的验证结论扔掉），`harness patch`
  立刻用 stderr 说一句「沙箱没清掉：…」并给出留下的路径。放在验证返回后立刻说，而不是
  等到收尾 —— 验证没过那条路径会提前 `return`，`--json` 那条会在 stdout 写一整段 JSON，
  两处都不是「人还会看一句话」的地方；走 stderr 也顺带保住了 `--json` 的「stdout 只有
  一行 JSON」。
- **`eval --remote-world` 不再是死旗标。** 它一直在 `eval` 的参数白名单里，HELP 与
  `docs/cli.md` 都说它会放行 `expect_effects` 用例，而 `remoteRunnerOf` 从不往
  `createRemoteRunner` 传 `world` —— 配了等于没配，带副作用的远程用例照旧被预检拒。
  （0.6.1 的发布记录还写着「0.6.0 已把两者接进 eval」，实际 `run.ts` 里从来没有这一行：
  假修复记录比缺文档贵，它会让下一次评审跳过这条。）现在接上了；`--remote-world` 单独
  出现也报错（不静默忽略一个「以为生效了」的旗标）。测试从 `evalCommand` 进，不再只测
  直传构造参数。
- **用法错的退出码统一成 2。** `harness run` 空任务此前抛 `run.failed` ⇒ 退出码 1，
  而「漏了任务描述」是用法错 —— CI 会把「参数写错」读成「评测失败」，两条下一步完全不同。
  同一轮把 `code.invalid`（补丁删除 / 重命名 / 前缀不对 / 清单与补丁头不一致）与
  `code.unapproved`（没给 `--yes`）也归到用法错；`code.verify_failed`（沙箱验证没过）
  仍是 1 —— 那才是「跑了但没达标」。
- **`docs/invariants.md` 第 7 条把写盘顺序写反了。** 文档说「历史先写、后改文件」，
  而 `AGENTS.md` 与 `commit.ts` 头注都是「先写文件、再记 journal」（反了的话 `regress`
  会拿一条没生效的改动当基准）。使用者向文档写反承重顺序，恰好会诱导后来者「修」出更糟
  的状态。同时补齐意图记录这一层（崩在两步之间靠它按磁盘正文判定阶段），并把 README 的
  「九条」订正为十条。
- **`docs/storage.md` 不再宣称不存在的 `db rebuild` / `db diff`。** 全量重建的落地形态是
  `db sync`（迁移 + 幂等回填），对账看它的「未变」计数；§六那张四步表加了「这是计划稿、
  命令名后来变了」的标注。
- **`docs/cli.md` 补齐整条命令与参数，并加守卫。** 它此前缺 `history` / `balance` / `db`
  三条命令（README 却称它为「全量参数」）与十来个 flag。现在补齐；新增
  `tests/cli/cli-doc.test.ts` 双向钉住「白名单 ↔ 文档」—— 缺命令、缺参数、拼错参数名
  （`--no-promotex`）、文档里写了白名单没有的命令，四种都会报红。白名单本身从 `cli.ts`
  抽到 `cli/flag-spec.ts`：那个文件一被 import 就跑 `main()`，此前没法对表写守卫。

## [0.11.3] - 2026-12-05

### 修正

- **没跑成的采样不再冒充「没做对」。** 一条用例 3 次采样里崩 1 次，通过率就掉
  33pt —— 与门认定的一次真实效应（`rsi-warehouse` 的 +16.7pt）同一量级。以前这类
  采样照样进分母、照样能触发「基线过、候选挂」，于是一次端点 401 可以把一条真修好了
  的改动判成回归。现在 `stopReason ∈ {error, threw, timeout}` 的采样：
  ① 不进通过率的分母与 Fisher 的总数（`sampleTotals` / `sampleView`）；
  ② 不进「修好 / 退步」的名单（`passedValid`：过半按**跑成的**采样算）；
  ③ 被归因记成 `engineering`（见下）。判据只有一份：`evals/run/broken.ts`。
  只要崩过，结论里就会多一句「基线 N 次 / 候选 M 次采样没跑起来，已从分母排除」——
  排除改写了分母，而 4/4 与 9/9 不是一回事。一条用例**所有**采样都崩时判
  `not_comparable`：那是没有读数，不是失败。报告里的 `passRate` 仍按全部尝试算
  （「这次跑分完成得怎么样」），门要回答的是另一个问题。
- **工程故障单独记、不再提案。** 端点报错 / 超时 / run 抛出归为 `FailureKind:
  'engineering'`：排在同一轮所有模式之后、候选资产为空表、提案池里被摘出去。全是
  工程故障时这一轮直接收工，落一份带 `engineering` 的空轮记录（轮次 schema 5 → 6），
  停止理由是新的 `engineering_only` —— 与「没有失败样本」的下一步相反（去查端点，
  而不是继续跑）。此前它和「答错」同属 `repairRank 0`，于是 401 会拿到一条指向某个
  无辜技能的改写提案，花一整轮评测钱证明「还是不行」。
- **列表查询不再把 `raw` 拉出来。** `PgStore.runs()` / `cycles()` 原来是 `select *`，
  而这两张表的 `raw` 是整份报告 / 轮次 JSON（NAS 上 cycle 平均 18 kB 一行），
  体积九成在 TOAST 里。列表只画摘要，却把 20～50 行正文一起搬出库：实测报告列表
  9.95 ms → 3.90 ms。改成显式列名（详情页 `run()` / `cycle($id)` 仍然取 raw，
  单行、且「展开原始 JSON」是它的功能）。
- **索引与查询形状对齐（schema 1 → 2，迁移自动执行）。** 三处：
  ① 删 `harness_eval_case (name)`：这张表恒按 `run_id` 查，主键 `(run_id, name)`
  的前缀已经覆盖，索引只增加回填时 `delete + insert` 的写放大；
  ② 删 `harness_rsi_verified (proposal_id)`：同理，恒按 `cycle_id` 查；
  ③ `(workspace, finished_at)` 换成 `(workspace, (coalesce(finished_at, ingested_at))
  desc, id desc)` —— 列表与趋势的排序键是 `coalesce(...)`（老报告没有 `finished_at`），
  原索引对**表达式**无效，于是每条查询都退化成全表 sort。换完 `trend()` 走
  Index Scan（3000 行 0.043 ms）。`runs()` 仍会全表：它的 `count(*) over()` 要在
  limit 之前对每个候选行求值，这个绕不过去，也不值得为它拆成两条查询（count 本身
  也是全表）。
- **预算行的数字标明是下界。** 模型未定价时 `spentUsd` 来自余额差额（余额两位小数、
  结算还滞后），只能证明「至少花了这么多」。上一行「本轮成本」一直标着「账单下界」，
  预算行却印成 `累计已花 $0.1070 / 上限 $0.3000` —— 同一个数两种读法，读者会拿它算
  「还剩 64%」。现在两行口径一致；读数可信（模型已定价、账单只用来校准）时不标，
  因为那时它确实是估算值，标下界等于把精度说低了。

**依赖**：`@migor/agentia` / `@migor/agentia-pg` 由 `^0.11.2` 升到 `^0.11.3`（发版当日
升级当版依赖）。上游 `0.11.3` 的运行时代码与 `0.11.2` 逐字相同 —— 那版发的是随包
`AGENTS.md`（单源 `docs/usage-guide.md`）里补的三个公共出口说明，升级只把下限收齐，
本仓读到的类型与行为一条都没变。

**patch，因为判据语义只朝一个方向变窄。** 崩溃的采样从分母里出去、工程故障不再拿提案，
两者都让「能改的东西」变少而不是变多；`not_comparable` 是新增的**拒判**结论，不是新的
放行路径。按 `docs/operations.md` §什么算 breaking 的三条：加载期没变、磁盘格式只增
（轮次 schema 5 → 6，旧记录照读）、门的三条判据一条没放宽。

## [0.11.2] - 2026-12-03

> **patch，因为两件都不碰判据。** `docs/schema.sql` 是新增的**只读**产物（`db:ddl` 是
> npm script，不进 CLI，也不参与启动）；Dockerfile 修的是「构建从来没成功过」——那发生在
> **操作期**，且错误文案直接指出哪个模块找不到。按 `docs/operations.md` §什么算 breaking
> 的三条：加载期没变、判据没动（门 / `gate()` / 留出集规则一行没改）、磁盘格式没变
> （schema 仍是 1，没加迁移）。一条都不占。

### 新增

- **`docs/schema.sql`：可交付的库表 DDL。** 表一直是 `db migrate` 自动建的，缺的是能交给
  别人的那份结构 —— 给 DBA 审、给只读账号授权前查表名、在只给 DDL 的托管环境手工建库、
  以及「库里实际结构 vs 迁移跑全了没有」的比对基准。它是**生成**的（`npm run db:ddl` 读
  编译产物里的 `MIGRATIONS`），不是手写的：仓库里原来唯一像 DDL 的是 `docs/storage.md`
  §5.2 那份 0.5.1 之前的提案稿，表名还没有 `harness_` 前缀、缺两张表，却看上去一直像
  「文档」。`--check` 挂在 `npm run check` 末尾，落后即失败。
  已在真 PG 18 上验过（NAS 上建独立库灌一遍，`pg_dump --schema-only` 与生产库逐字节相同）。

### 修正

- **`Dockerfile` 的构建一直是坏的。** `npm run build` 要跑 `scripts/copy-assets.mjs`
  （把 `src/server/assets` 拷进 `dist`）与 `scripts/build-stamp.mjs`（写 `dist/BUILD`），
  而 `.dockerignore` 排着 `scripts`、`Dockerfile` 也没 COPY 它 —— `docker compose up --build`
  停在 `Cannot find module '/app/scripts/copy-assets.mjs'`。上岛包那条路（
  `scripts/docker-bundle.mjs` 的白名单）漏的是同一处。两处都补，并加
  `tests/deploy/container.test.ts`：build 脚本引用的每个 `scripts/*.mjs` 必须在 Dockerfile
  的 COPY 清单、dockerignore 放行名单、上岛包白名单里都在。
- `docs/deploy.md` 的「第一次部署」补上工作区这一步：`harness init` 只写 `appName`，
  缺 `store.urlEnv` 时 `db migrate` 以退出码 2 反复重启、缺 `server.apiKeyEnv` 时页面能开
  但接口一律 401。三种漏法列了表。
- `docs/storage.md` §5.2 标清「这是提案稿，不是现在的库」，并指向生成的 `schema.sql`。

## [0.11.1] - 2026-12-03

> **patch，因为只修错、没动判据。** 两处都是「记录读错了」：`holdoutSkipped` 让
> 「没验成」不再冒充「验过且拒」，`holdoutBatch` 让对象不再被当字符串丢掉。判重确实
> 变得**更少**跳过了，但跳过的是本来就不该跳过的那一类 —— 这是把错的答案拿掉，不是把
> 门槛调松。`dist/BUILD` 是工具，不参与任何判定。按 `docs/operations.md` §什么算
> breaking 的四条，一条都不占。
>
> **真机验证到哪一步（说清楚，别让它冒充「都验过了」）。** 按新顺序以 0.11.0 同版本
> 重部署，`/app/dist/BUILD` 与本地逐字节一致，`schema` 落成 5。但 `holdoutSkipped`
> **没有被真机触发**：它要求「门过了、又没有可用批次」，而 `rsi-warehouse` 那边 `hold03`
> 回流成 train 后恰好封住了同族提案（三轮各换一种思路都撞在它身上），走不到留出集。
> 这条只有单测。详见 `docs/deploy.md`「第一次按新顺序走」。
>
> **旧记录一次性不追溯**：`schema: 4` 的那种形状（门过 + 无批次）没有 `holdoutSkipped`
> 字段，读侧无从判断，仍会被当已知答案。不猜、不改写历史。

### 变更

- **「留出集没验成」不再被当成已知答案**（`rsi/cycle/prior-attempts.ts`）。批次用完 /
  预算不够 / 验证崩了都不是对补丁的判定，可它们在记录里与「过了门、验过、答案是拒绝」
  只差一个字段：它被收进已知答案后，那条提案每次出现都被跳过 —— 而它其实一次都没跑过。
  写侧现在在 `verified[]` 上落 `holdoutSkipped`（结构化标记，不靠匹配理由文本：
  `whyNotWorthAccepting` 的拒绝也是 `gate.ok + 无 holdout`），读侧与 `incomplete` 同级跳过。
  反向边界保留：没配留出集的工程，「门过了却没采纳」仍是已知答案。
- **`dist/BUILD` 构建戳**（`scripts/build-stamp.mjs`，随 `npm run build` 生成）：一行
  `版本 · git sha · clean|dirty · 实装的上游 agentia 版本 · 构建时刻`。用途是把
  「哪一份代码在跑」与「这是第几个版本」拆开 —— 上机验证不必先升版，而版本号只对应
  真正发出去的包。`dirty` 说明这份构建不对应任何提交。

### 修

- **`CycleRecord.holdoutBatch` 的读侧把对象当字符串丢掉**（`rsi/record/cycles.ts`）。
  写入侧一直是对象、读侧只认 `string`，于是库里 `holdout_batch` 列恒为 null（与 `shrink`
  那次「对象被当 boolean 过滤」同一个错法）。现在完整解析，`ingest` 存批号。

## [0.11.0] - 2026-12-03

> **minor 不是因为它大，是因为它改了判据。** `docs/operations.md` §什么算 breaking 的
> 第 2 条「判据变严或变松」明确点名了门、`gate()`、`isWorthAccepting` 与留出集规则 ——
> 这一版同时动了前三处：`solidlyFixed` 由「过半」改成「全过」、显著性判据从合并比例 z
> 换成单侧 Fisher 精确检验、候选验证会在判死时提前收工。同一份历史报告在新旧版本下
> 可能给出不同结论，`^0.10` 的区间装不下这件事。
>
> **本节含 `0.10.2` 的全部改动。** 那一版只为部署验证而设（NAS 上的两个 RSI 工程跑的
> 就是它），**既没发 npm 也没打 tag** —— 与 0.10.0 的处境相同（见下文 0.10.0 节的说明），
> 记在这里是为了让「`npm view` 跳过 0.10.2」有个出处，而不是被人当成丢了一个版本。
>
> 三批改动，全部来自 `docs/reviews/2026-12-03-rsi-code-review.md`：先修判定链的
> 统计错误（五处），再清效能债（第 6、8、9 条），最后补**统计分辨率**与**收敛判据**。
> 通用性核对又补了第四处（判重的键从「补丁」改成「实验」，见评审 §10）。

### 变更

- **「修好了」要求候选侧全部采样都过**（`evals/gate/compare.ts`）。此前 0/3 → 2/3 也
  算 `passed`（`passedSamples * 2 >= samples`），而 `whyNotWorthAccepting` 见到
  `fixedCases` 非空就直接放行 —— 真实 p=0.5 时观测到 ≥2/3 的概率正好 50%，等于把一次
  抛硬币记成一次修复。现在与门那侧的 `collapsed`（候选 0/N）对称：一次都不能挂。
- **显著性判据换成单侧 Fisher 精确检验**（`evals/gate/significance.ts`）。合并比例的 z
  在 p→0/1 时给出错误符号：0/3 → 2/3 旧判 z=1.73「显著」，精确 p=0.20。判据是
  `p ≤ α`（精确检验离散，n=3 时最极端的表 p 恰好 0.05）。`z` 仍返回，只作参照。
  代价是更保守（3/3 → 1/3 的 p=0.20），但那条仍被否决 —— 布尔翻了，硬判据不看 p。
- **`skipped` 带原因**（`budget` / `decided`）。`gate` 只把预算截断判 `incomplete`；
  「判定已定」的早停允许按交集比，并在理由里注明只比了几条。

### 新增

- **留出集判拒即停**（`rsi/verify/holdout.ts`）。留出集只能否决，首条用例塌到 0/N 之后
  剩下的用例不可能改变结论。真机上一批 2 条的留出集，第二条花了 52,232 token 去确认
  「没别的问题」（占那一轮 19.8%）。`runSuite` 因此加了 `onCase` 回调。
- **留出集抓到的用例回流成 train**（`rsi/verify/promote.ts`）。消耗制仍然保留，但被
  抓到的用例会从 holdout 转成 train：只删 frontmatter 的 `split` / `phase`，正文一个字
  不动，**0 次模型调用**。下一轮的提案必须同时满足它。`--no-promote` 可关掉。
  `acceptProposal` 同步补一道：`outcome` 缺留出集记录时还要查消耗账上这条提案有没有
  没通过 —— 否则「抓到了、转走了」会把「绕过 runCycle」那个洞打开。
- **教训带上失败改动的片段**（`LessonEntry.diff`）。此前只有「改 X，没兑现」，模型看不到
  上次写了什么，换个措辞再写一遍；真机上是同一族提案被留出集连拒两次。
- `evals/run/assert-effects.ts`：副作用断言的前置校验从 `run.ts` 搬出（单文件 400 行守卫）。

### 效能（评审第 6、8、9 条）

- **提案多模式并行**（`rsi/propose/propose.ts`，`LlmProposer` 的 `parallel`，缺省 3）。
  每个模式一次模型调用，彼此完全独立（目标、证据、audience 各算一份）—— 串行跑只是把
  三次互不依赖的往返排成一队。结果**按模式顺序**返回（不按完成顺序）：候选验证按这个
  顺序挑第一个，网络抖动不该决定先验谁。`parallel: 1` 可逐位复现旧行为。
  代价是取消的即时性变弱：最多只剩「已起飞」的那几次，不再是「一个都不再发」。
- **`readCycles` 增量缓存**（`rsi/record/cycles.ts`）。这一层是全量读，每次调用把目录下
  所有 JSON 重新 parse。轮次记录不可变（`atomicWrite` 写新文件名），所以「文件没变 ⇒
  解析结果没变」，键取 `mtimeMs + size`。实测 500 份记录（每份含 baseline + candidate）：
  首次 8.0ms → 命中 1.1ms（7.3×），且 `--watch` 每轮只新增一份时不再随轮数变慢。
  写侧 `forgetCycle` 主动失效，不依赖文件系统的 mtime 分辨率。
- **候选验证的目标用例先行 + 判死即停**（`evals/run/run.ts` 的 `order`、`rsi/verify`）。
  基线里失败的用例排到最前（顺序不改结论，指纹仍按原序算）；当「跑过的没有一条由挂
  变过」且「剩下的用例在基线里本来就全过」时收工 —— 那种用例最多持平，不可能贡献
  `fixedCases`。`skipReason` 因此支持惰性求值：预算与「判定已定」是两个中断源，谁先到
  谁就是原因。缺省**关**（`verifyWith` 显式打开）：`regress` 与手工采纳要的是完整读数。

### 统计分辨率与收敛（评审 §1.3 / §1.4 / §2.2）

- **每条「没有退步」的结论自带可检出下限**（`evals/gate/power.ts`）。p 值回答「通过率
  这个边际量变了没」，不回答「小于多少的差异这次根本看不见」。3 条 × 3 次在 p≈0.85 时
  的最小可检出是 **41.8pt**（`mdd = 2.4865·√(2p̄(1−p̄)/n)`），而「p=0.62 不显著」此前被
  读成「确认没退步」。现在 `significance()` 返回 `cases` / `perCase` / `mdd`，`gate()` 给
  `pass` 与 `case_regression_flaky` 挂一句「可检出下限是 Xpt —— 比它小的差异没有被观测到，
  不等于不存在」；`mdd < 10pt` 不挂（设计已经够细时那句只是噪音）。
  两端比例用半次伪计数平滑：不平滑时 9/9 全过会算出「能分辨任何位移」，与事实相反
  （9 次全过对 p=0.9 的检出率只有 0.39）。
- **「不显著 ⇒ 加大 --repeat」换成「⇒ 加用例」**（`gate.ts`、`rsi/verify/verify.ts`）。
  N 与 R 对标准误的贡献完全对称（`se ≈ √(2p(1−p)/(N·R))`），但只有 N 扩大覆盖。理由里
  给出「约需 Y 条用例」（`casesFor`，按 `mdd ∝ 1/√N` 折算），可以直接拿去写用例。
- **同一份资产上逐字相同的提案不再重验**（`rsi/cycle/prior-attempts.ts`）。一轮只验一个
  提案，而模型在看不到「上次提的就是这一条」时会稳定地重交同一份正文 —— 于是额度花在
  已知答案上，真正的新提案连机会都没有。只认 target + before + after + settings 全等、
  **资产指纹相同**、且**跑的条件相同**（模型签名 / 总样本数 / train 用例名集合三项全等）
  的轮次；任一项在任一侧缺席都当「不可知」照验。`incomplete`（预算截断）不算结论。
  轮内也去重。
  **已知答案不占 `maxVerify` 名额**：去重排到额度分配之前。此前去重在 `consider` 里
  （`slice` 之后），`maxVerify: 1` 且第一条恰好是已知答案时这一轮零验证，收工理由还会
  写成「超过本轮验证上限」—— 而它同时把「加用例再试」这条建议变成死路（加完用例重跑，
  同一份补丁仍被判重，人看到的是「用例白加了」）。
- **零采纳但回流了留出用例 ⇒ 再跑一轮**（`rsi/cycle/rounds.ts` 的 `stopReasonOf`、
  `watch.ts` 的 `RoundTick.promoted`）。被留出集拒掉的轮次会把抓到的用例转进 train，
  下一轮每个候选都要在它们上面过 —— 此时收工等于把刚买到的判据丢掉（此前回流写进了
  磁盘，下一轮却要等人手动重跑）。判据从「这一轮采纳了几条」换成「下一轮的输入变没变」；
  不需要新开关：`--rounds` 是上界，回流是消耗制的，循环不可能空转。

### 依赖

- `@migor/agentia` 的声明下限 `^0.11.1` → `^0.11.2`。此前只是范围允许、实际验的一直是
  0.11.1，而 `npm install` 现在拿到的是 0.11.2 —— 把「验过的」和「会装到的」对齐。
  这一版的门禁（1462 测试、coverage 94.13 / 85.03 / 94.55）就是跑在 0.11.2 上的。
  `@migor/agentia-pg` 的 `^0.11.2` 未变。

### 已评估、不采纳

- **prompt 前缀重排（评审第 7 条）**。前提不成立：提案器每轮只调 1 次（真机读数：一轮
  1 个模式），没有第二个调用可共享前缀；唯一重复调用的场景（超长时的压缩补救）重发的
  是同一个字符串，本来就能命中。而缓存机制本身是好的 —— 用例侧 9 次运行的
  `cacheRead` 命中率 77%（共享前缀就是 system + 资产正文）。缺的不是重排，是**可共享
  的前缀**；改动顺序反而有质量风险，所以不做。

## [0.10.2] - 2026-12-03

> 先用于本机与 NAS 的部署验证，**暂不发 npm**。有行为变化的一处：`rsi status` 在没有
> 采纳记录时也会打印留出集进度（此前被一句早退吞掉）。

### 新增

- **`deploy/nas/docker-compose.rsi.yaml`：在 NAS 上跑 RSI 的批处理形态**。看板容器没有执行口
  （entrypoint 只 `serve`、路由只读、`unc docker` 没有 `exec`），此前「在 NAS 上跑 RSI」只能靠
  改 compose 的 command 并重建项目，看板会中断。现在起第二个一次性容器：`/app` 只读挂看板
  那份（验的必须是看板上正在跑的那一版代码）、独立工作区卷、不连库（走文件后端）。
  `docs/deploy.md` 第七节记了六个坑（compose 插值吃掉 `$d`、隐藏标记文件让解包被跳过、
  工作区包漏 `tools/` 导致 `asset.invalid` 等），以及三个工程的真机读数。
- **`examples/rsi-warehouse` 补上留出集**（两族：`hold01-price-first` 价格优先、
  `hold02-supplier-outage` 晨光缺货），`split: holdout` + `phase: 1`，一批 2 条只用一次。
  它的报价与时效原来写在桩的 `returns` 常量里 —— 常量意味着「世界只有一种状态」，
  换场景的用例根本造不出来。改成引用 `suppliers.*` 世界路径后才发现：**给陌生工程补
  留出集，第一步是问桩能不能表达那个场景**。真机读数与被拒提案的正文记在
  `examples/rsi-warehouse/README.md` 与 `docs/rsi.md` 的补记里。

### 修复

- **`rsi status` 在被拒之后仍能说清「剩几批」**（`cli/commands/rsi/inspect.ts`）。留出集
  进度那一行原来挂在 `entries.length === 0` 的早退**之后**，于是一轮被留出集否掉的工程
  只剩一句「还没有任何采纳记录」—— 看起来像什么都没发生。而「刚刚那批给谁用掉了、
  还剩几批」正是那一刻最该看的两句话。空状态同时指向 `rsi ledger`（被拒提案的正文与
  理由只在那里）。

## [0.10.1] - 2026-12-02

> 这是一次 **patch**：没有新功能，全部是 0.10.0 之后的评审修复（两轮，见
> `docs/reviews/2026-12-02-architecture-review.md` §七、§八）。有行为变化的三处
> 都在下面「行为变化（要迁移）」里，升级前值得扫一眼 —— 尤其是 `--max-cost` 的口径
> 与 `stops.jsonl` 的 `lastError` 格式。
>
> 这一轮的题目是**「守卫的粒度选错了代理指标」**：文件拆干净了，复杂度搬进了函数；
> 错误有码有 detail，却没人读也没人打。

### 新增

- **`HARNESS_DEBUG=1`：出错时展开原因链与栈**（`errors.ts` + `cli.ts`）。`HarnessError.detail`
  此前是纯写入字段（405 处抛出往里塞原始异常，全仓没有一处读），CLI 顶层只打一行 message
  —— 一个跑在容器里、跑一夜的工具，出事时人手里只有一行字。现在：
  - `describeError(e, deep)` 的深读模式逐层展开 `detail` / `cause`（最多 6 层，每层一行
    `  由: [code] message`），detail 不是 Error 时截成 400 字符，循环引用不抛；
  - `detail` 同时进标准库的 `Error.cause`，外部工具（pino / Sentry）不必知道本仓的约定；
  - 没设 `HARNESS_DEBUG` 时行为不变（一行，不带栈）—— 默认输出是给人读的，不是给日志读的。
  - 顺手修掉 `describeError` 注释「不吞栈」与实现不符的那句。

- **`skipped` 与 `incomplete`：预算停下来这件事进报告了**（`evals/report` + `evals/gate`）。
  `--max-cost` 在**用例边界**停（不在采样中间停：一条用例跑一半，那半批样本与其它用例的
  口径就不再一致）。停下时报告落 `skipped: N`，`gate` 见到它就判 `incomplete` —— 这一轮
  **没有结论**，不是「通过」。`incomplete` 与 `case_set_changed` 刻意分开：后者的下一步是
  重跑基线，前者的下一步是加预算（或缩小 `--only`），两条的处置正相反。

  `skipped` 只在 `> 0` 时写入：`skipped: 0` 会让「跑完了」与「跑了一部分」在 JSON 里长一样。

### 行为变化（要迁移）

- **`--max-cost` 的口径写出来了**：它是「**开下一个花钱阶段之前**的闸」，不是精确到分的
  上限。单次验证可能超支，超支幅度上限是**一条用例**。`--help` 与 `docs/rsi.md` 的预算段
  各写了一遍 —— 在此之前，文档让人以为「上限就是上限」，于是 `--max-cost 0.01` 实花 0.5
  会被当成 bug 而不是口径。

- **`stops.jsonl` 新增 `acceptedRounds`**（`rsi/record/stops.ts`）。`accepted` 一词在三层
  指三件事（轮次记录里是提案数组，停手记录里是「有推进的轮数」），而盘上的 JSON 没有注释。
  现在**两个键都写**：新读者读 `acceptedRounds`，上一版（或外部脚本）读 `accepted` ——
  只写新键会让老读者把「推进了 3 轮」读成 0。读取侧归一化（`acceptedRounds ?? accepted`），
  老记录照常读得动。`rsi --watch` 的输出同步改成「有推进 M 轮」。

- **`appendStop` 改用 `appendDurable`**（`O_APPEND` + fsync）。它原来用 `appendFileSync`
  不 fsync —— 与它自己的存在理由（「容器被 OOM 杀掉之后第二天早上靠这一行」）矛盾。

- **`stops.jsonl` 的 `lastError` 现在带错误码**（`[code] message`，取自 `describeError`）。
  原来取 `err.message`，于是「模型端点 401」与「用例路径写错」在盘上又长得一样了 ——
  而那正是 `lastError` 存在的唯一理由。`HARNESS_DEBUG=1` 时连原因链与栈一起存
  （JSON 把换行转义，`stops.jsonl` 仍然是一行）。

### 门禁

- **架构守卫：动态 import 必须逐条登记**（`tests/architecture.test.ts`）。原来的 `importsOf`
  只匹配 `from '...'`，注释自称「动态 import 本仓没有」，实际已有 3 处 —— 一个
  `await import('../server/web.js')` 就能绕过全部六条分层断言而 CI 是绿的。现在静态与动态
  一起收，且**双向断言**（多一条、少一条都红）。`stripComments` 先把注释换成等长空格
  （保行列号），避免把注释里的示例 import 当成真依赖。

- **架构守卫：单个 function/class 不超过 200 行**。文件守卫管不到函数，于是 8 天里文件被
  拆干净（最大 399）而复杂度搬进了函数。allowlist 只放 3 个 class（各带理由），同样双向
  断言 —— 过期的豁免会掩护下一次退化。

- **e2e 前置校验 `dist/` 新鲜度**（`scripts/offline-e2e.mjs`）。忘了 `npm run build` 时它
  静默测旧代码并全绿 —— 比报错更糟，因为给出的是「刚改的没问题」的错觉。现在比 mtime，
  旧的直接失败并说清「这轮测的是旧代码，而它会全绿」。

- **`rsi/cycle/` 内部三层依赖 + `cli/commands/` 无孤儿文件**。前者把「叶子 → 组合 → 多轮」
  写成断言（`watch.ts` 直接调 `apply-winner` 会让「谁决定什么时候落盘」出现第二个答案）；
  后者防一种极安静的漏接：文件写了、tsc 绿、测试绿，`harness <新命令>` 却是「未知命令」。

- **覆盖率门槛从 87 / 79 / 88 提到 93 / 83 / 92**。原门槛比实际（93.87 / 84.51 / 93.29）
  低 6 个点 ⇒ 等于没在守：删掉一个分支测试也照绿。

## [0.10.0] - 2026-12-02

> **这一版打了 tag，但没有发到 npm** —— 0.10.1 是第一个对外发布的 0.10 版本，
> 内容含本节全部改动。记在这里是为了让「`npm view` 找不到 0.10.0」有个出处，
> 而不是被人当成丢了一个版本。
>
> 这一版的题目是**「无人值守能不能说清为什么停、能不能拦住不该发生的事」**。
> 前两条（陌生工程能接入、花钱有硬闸）在 0.9.x 已经成立，这一版补的是第三与第四条里
> 最硬的两个缺口：停手不留痕、授权边界不存在。

### 新增

- **停手留痕**（`rsi/record/stops.ts`）。`rsi --watch` 每次收工都会往
  `.workspace/rsi/stops.jsonl` 追加一行：`{at, reason, rounds, accepted, costUsd, costKnown,
  failures, lastError?}`。容器里跑一夜之后，`stdout` 已经跟着容器没了 —— 这一行是第二天
  早上唯一能回答「为什么停、停在几轮、花了多少」的东西。

  四种以上的停手理由各有各的下一步（`budget` 加预算 / `no_failures` 别再跑 /
  `awaiting_approval` 去放行 / `error` 看 `lastError` / `signal` 是人让停的），所以 `reason`
  是词表而不是自由文本。两个刻意的口径：`costKnown: false` **不当 0**（读成 0 会让人以为
  这一夜免费）；`lastError` 只记原文而不是条数（「端点 401」与「用例路径写错」在盘上必须
  分得开，因为处置方式正相反）。

  `--on-stop <命令>` 把同一份 JSON 写进它的 stdin（webhook / 告警脚本的一层壳）。顺序是
  **先落盘、再外呼**：外呼可能超时或被防火墙吞掉，而「停在哪」这条事实不能依赖外部世界。
  两步都吞异常并 `warn` —— 通知失败不是运行失败。

- **`rsi doctor` 报「上次停手」**：理由、时刻、轮数、成本、失败数、最后一条错误，紧跟
  在锁 / 中间态 / 待批之后。`doctor` 是「开跑前该看的那一眼」，而这一眼里最该有的正是它。

- **授权边界 `rsi.protect`**（`config/rsi.ts` + `rsi/propose/protect.ts`）。配置里列一份
  由人维护、RSI 不许自动改写的资产（路径或 `skill:xxx` / `agent:xxx` 两种写法）。判定在
  **提案边界**，三种入口（初始提案 / 换目标重试 / 消融）走同一段过滤 —— 只在最初那份
  列表上筛，等于给「换一个目标再试一次」留后门。命中就连验证都不花（判定在跑评测之前）。

  拦下的每一条都进 `rejected` 并给出完整句子（「在 rsi.protect 里（"skill:x"）—— 这份
  资产由人维护，RSI 不改」），否则事后只看到「这轮少了一条提案」，分不清「模型没提」与
  「提了被拦」。三条边界：**通配符不生效**（授权边界必须一眼能核对）、**拼错的键要炸**
  （`protected` 静默不生效等于保护不存在；报 `config.invalid`，退出码 2）、**它不在资产集里**
  （任何提案都改不了它，包括「把这项保护删掉」）。

- **人审闸 `--require-approval <l1|l2|l3>` + `rsi accept --pending <id>`**
  （`rsi/accept/approval.ts`）。过了门但级别达到阈值的结构改动**不落盘**，改写一条
  `.workspace/rsi/approvals/<id>.json`，轮次记录里落 `pending`（与 `accepted` 互斥）。
  应用时只守一条：`beforeHash`（整份文件的 sha256 前 16 位）与磁盘一致 —— 人批准的可能是
  「昨天那一版正文」，而中间另一轮已经改过它。`commitAccept` 里还有第二道逐字比对。

  `accept --pending` **不重跑评测**（前提是「当初已过门，人只是没让它落盘」；再验一遍既贵
  又引入新采样噪声，会让「人批过的」与「当初验证的」变成两份），也**不需要模型凭据** ——
  「半夜拿手机登一台没配 key 的机器放行」正是审批闸要支持的场景，所以这条分支排在
  `requireModel` 之前。

  `rsi status` 在历史之前打待批队列，命令行直接给出下一步命令（`rsi accept --pending <id>`）。

### 行为变化（要迁移）

- **`--require-approval` 缺省 L3**：`--knobs l3` 下**换模型**的提案不再自动落盘，会停在
  审批队列里等人跑一条 `rsi accept --pending <id>`。代价是「默认情况下换模型要人批一次」，
  这个代价是刻意的：`model` 一换，成本基准与行为同时变，而门只能证明「这一次没变差」；
  工具表（L2）与描述（L1）的后果下一轮评测立刻可见，模型不会。

  阈值只会**更早**拦，不会更晚：写 `l2` 是「改工具表的也要人批」，写 `l1` 连改
  `description` 也要。**没有「全放行」的取值** —— `--dry-run` 才是「先看一眼什么都不落盘」
  的那个开关，而它不排队。

- **`CYCLE_SCHEMA` 3 → 4**：新增 `pending` 字段（只增、读侧兼容）。老记录读得动，只是
  没有这个字段 —— 那正确表示「那时还没有审批闸」。

### 修复

- **`npm run build` 先清 `dist`**（`package.json` 的 `clean`）。`tsc -p` 不清理 `outDir`，
  于是重排/改名后的旧产物会留在 `dist/` 里被打进发布包（实测：`config-balance.js` 跟着
  `app.tar.gz` 上了 NAS，`/app/dist` 同时存在新旧两份）。判据是 `ls dist | grep '^config-'`
  为空。

### 测试

- 新增 26 条单测（`tests/rsi/stops.test.ts` / `protect.test.ts` / `approval.test.ts` /
  `rsi-authz.test.ts` + `watch.test.ts` 的 3 条），覆盖四种停手理由各写一行、末行半截算
  `corrupt`、指纹不符拒绝、通配符不生效、拼错键报错、L3 待批与 L0 放行。
- `scripts/offline-e2e.mjs` 从 55 条加到 **61** 条：停手留痕（`stops.jsonl` 一行 +
  `--on-stop` 收到同一份 JSON + `doctor` 打出「上次停手」）、`rsi.protect` 命中（资产未动、
  理由点名）、`accept --pending` 两态（指纹不符 ⇒ 退出码 1 且一个字不写；指纹相符 ⇒ 落盘 +
  队列清空 + journal 留痕）。
- 反向验证做了两次，因为第一次不够狠：

  ① 摘掉 `runWatch` 里的 `onStop` 回调 ⇒ `watch.test.ts` 13 → 11 pass / 2 fail。它证明的是
  「回调被调用」，还够不到「行被写进盘」。

  ② 把 `appendStop` 的 `appendFileSync` 换成空实现 ⇒ `stops.test.ts` **1 pass / 4 fail**
  （唯一绿的是「文件不存在时返回空」，它本来就该绿），离线 e2e **61 → 59**，红的正是
  「停手写一条 stops.jsonl」与「doctor 打出上次停手」两条，其余 59 条不动。

  第二次才是这一条要的证据：它钉住的是**落盘这个副作用**，而不是一个恒真的返回值；而且
  失败范围精确落在那两条断言上，说明变异没有意外波及其它路径。恢复后单测 5/5、e2e 61/61。

## [0.9.1] - 2026-12-02

### 新增

- **病根定位**（`src/rsi/detect/blame.ts`）：把「世界没变」这个症状拆成「缺指令」与
  「按错规则做了」两种病因。判据用的是失败证据里的两个字面量 —— 实际发生过的 A 与用例
  要的 B：某个**走过的**资产正文若有一行写着 A、且那一行里没有 B，那它就是在字面上叫人
  做 A。同一行里 A、B 都写了（「首选 X；X 不可用则 Y」）不算；**分在两行算** ——
  第一行「首选 X」＋第二行「X 缺货才用 Y」只覆盖缺货，覆盖不到「X 赶不上时效」。
  纯数字不参与（那是「哪个数写错了」，归 `propose/numerals.ts`），没走过的资产不参与。
  **数值另有一条**（`blame.ts` 的 `blameNumeric`）：数字是算出来的，正文里没有那一行，
  所以病根按「唯一走过的那份技能」定 —— 口径只能由它定义。三条限制防止乱指认：只认技能、
  必须恰好一份、正文里至少有一个数字。

- **写不到的用例预检**（`evals/run/run.ts` 的 `assertEffectsReachable`）。一条
  `expect_effects` 若没有任何桩的 `effects` 能写出**这个值**，它永远不可能通过 —— 它不会
  报错，只会稳定地红、稳定地被归因成 `omission`，RSI 每一轮都为它提案。判到值而不只是
  路径（能写 `status`、但只会写成 `suspended` 的桩，对「期望 active」等于没写）。三个不
  误伤的例外：`to` 带插值 / 期望值就是 seed 的值（那是「不许变」）/ `advance` 推的
  `clock.now`。

- **工具桩能表达「查不到」**（`assets/tool-stub.ts` 的 `not_found`）。模板引用世界里不存在
  的路径，此前一律抛错 —— 模型把它读成「系统故障」，于是「这件东西不存在」这种业务答案
  永远测不出来。现在可以声明 `not_found: "没有找到发票 {{args.invoiceId}}（请确认票号）"`，
  降级发生在**写世界之前**（零副作用），且探测与求值共用同一套替换规则：两份实现只要差
  一处，降级就永远不生效。

- **工具桩支持入参规范化**（`normalize: { invoiceId: ["trim","upper"] }`）。真实工具是
  `trim().toUpperCase()`，客户写 `inv-1001` 真实查得到、桩查不到。键必须出现在 `input`
  里，写错加载期就报 —— 与其它口径一致，不在运行到一半时才发现。

- **工具桩能表达审批挂起**（`approval: "required"`，透传 `AgentTool.approval`）。此前
  harness 有 `suspended` 词表、有 `expect_stop` 断言、**没有任何东西会产生它** —— 能力
  造好了没入口，审批类 agent 一条也测不了。现在调用后世界进入待审批、不产生副作用。

- **`expect_not_matches`**：反向正则断言（数组，加载期逐条编译，与 `expect_matches` 写同
  一个值即拒）。挡的是「同一件事的另一种写法」—— 千分位 `12,800`、措辞「我没能查到」，
  此前只能靠枚举同义词去猜，而猜不全就是假失败。

### 行为变化

- **候选表让病根优先于 `omission` 例外**（`propose/targets.ts`）。`omission` 的「主 agent
  提到最前」此前把两种成因吃成一种：真机（`examples/rsi-warehouse`）里技能写着「首选新元
  商贸」而用例要「晨光乳业」，候选表却指向主 agent，提案于是加流程绕开那句错规则 ——
  用例绿了、token +47.4%、那句错话一字未动。现在有病根时它排第一，主 agent 留在表里但
  退到最后（病根改不动时 `alternate` 才换过去）。没有病根时行为完全不变。

- **没碰病根却把正文撑大 ⇒ 提案直接拒**（`propose/sane-proposal.ts`）。判据只有两件：
  补丁碰没碰到病根那句、净增有没有超过 25%。25% 的依据是两头 —— 绕开病根那次净增 160%，
  而真正的修法（给「首选新元」补时效条件）净增 0 字，中间留一个数量级。拦在验证之前，
  不花评测钱。

- **起草剥掉「缝补丁模板」的正则**（`case/draft-shape.ts` 的 `dropPatchCopy`）。同一个真机上，
  补丁要求回答里写一行自证，起草器就把它拼成 `expect_matches: 首选[\s\S]*故选` —— 红绿双跑
  当然成立（它测的就是那个补丁），换任何一个正确修法立刻红。判据刻意收窄到
  **正则 + 通配符**两个条件同时成立：模板带变量、模型没法照抄，只能用 `[\s\S]*` 把两端缝
  起来，这个缝合动作就是物证。`expect_contains` 不在其列 —— 修复本来就会引入新行为，
  断言那个行为是对的（H-5 那条端到端用例的反例：`expect_contains: 核对订单` 的新词确实
  来自修复，但它描述行为，任何做对这件事的修法都满足它）。边界与代价都写在函数注释里。

- **数值型病根：改到别处就拒，不看净增**（`propose/sane-proposal.ts`）。字面量错可以靠
  「加条件」在别处补救，数值口径不行 —— 它只能定义一次，定义两次就是两份真相。真机上
  出现过一条「在主提示词里重写折算口径、并声明政策条款作废」的补丁，净增 **−2.3%**，
  按涨幅判完全合法，可技能里那个错常量从此被冻结成死规则。现在改的不是病根那份资产、
  就拒。

- **起草区分「行为不稳」与「措辞不稳」**（`case/draft-reading.ts`）。绿跑 2/3 此前一律
  判 `flaky` 并建议「先重跑」，而真机上那次行为断言 3/3 全过、挂的只有
  `expect_matches: 未(满|到)\s*7\s*天`（模型换个说法就挂）—— 重跑一万次也不会绿。
  现在按断言类型分：行为类全过、挂的只有文本类 ⇒ 措辞问题，删掉那句，别重跑。

- **病根定位不再把「两句各管一头」判成说反了**（`detect/blame.ts` 的 `coversBothSides`）。
  正文里「窗口内 → approved」与「超出窗口 → rejected」各占一行、各自独立，资产已经把两条
  路都覆盖了 —— A 出现在正文里是因为它本来就是合法结论，不是因为哪句说反了。判据是
  「B 那一行不再提 A」，中文按两字片段比对，才抓得住「新元」对「新元商贸」这种简称。
  不做这条的实测后果：提案会在**正确**的条款上加「以客户最新陈述为准」，用例绿了、真正的
  病根（主提示词里「沿用第一次判断」）一字未动，两份真相并存。

- **部分采样失败也算失败样本**（`detect/attribute.ts` 的 `collectFailures`）。`passed` 是
  「多数通过」，不是「没坏过」：5 次采样坏 1 次、用例级判 `passed` 的，此前整条不进失败
  模式 —— RSI 连看都看不到，连跑两轮都报「没有失败样本」。而抖动的成因往往正是那句
  「有时生效、有时不生效」的指令，它比稳定失败更该修。

## [0.9.0] - 2026-12-02

> 0.8.2 没有单独发布到 npm，它的内容包含在本版里。

### 新增

- **`case draft` 被拒时说清「哪一步不行」**（`rsi/case/draft-reading.ts` 的 `judgeDraft`）。
  此前 `note` 只有三种笼统结论，最常见的一种是「修复后仍然失败 —— 断言写过头了，**或者**
  这次修复没有真的解决它」。两件事的下一步动作相反：改断言要花钱花人，重跑只是再采几次。

  判定顺序改成**先看稳定性、再看责任侧**：`powerless`（红跑就绿）/ `flaky`（单行部分采样
  通过 ⇒ 修复不稳，先重跑）/ `partial`（参数化多行不全过 ⇒ 断言不普适，重跑没用）/
  `assertion`（新断言在修后仍不成立）/ `regression`（原断言在修后挂了 ⇒ 是修复弄坏的）/
  `mixed`。归责能成立是因为红跑用的是**只有新断言**的草稿：红跑也失败的那句一定是新断言，
  绿跑里冒出的新句子只能来自原断言。

  两处容易踩的坑一并钉住：`mergeFailures` 的「（2/3 次）」后缀在红绿两侧不同，比对前必须
  剥掉，否则同一句会被误判成回归；`combineReadings` 把「N 行 × M 次」压成一对 `samples/passed`，
  「1 行过 1 行没过」与「同一行 2 次里 1 次过」长得一样 —— `RunReading.rows` 就是为了分开
  这两者（前者改断言，后者重跑）。

  真机（2026-12-02）：`examples/rsi-relay` 起草成立（红 0/3 → 绿 3/3）；同一套代码在
  `examples/rsi-blank` 上报 `修复不稳：绿跑 2/3，1 次回到修复前的行为 —— 先重跑确认，别先改断言`。

- **提案器能改数值常量了**（`rsi/propose/numerals.ts`）。`examples/rsi-ledger` 的缺陷是
  规则常量写错（公司餐饮限额 200，技能写 300），三轮提案都没改那个数，而是加更多流程
  约束，token 涨 20%～68% 被门拦下。

  两处根因都在提示词：系统提示词写着「你只能改措辞、结构、检查清单、输出格式要求」，
  又写「默认的改动方向是增补或收紧」—— 合起来读，数字不是能碰的东西。现在列一节
  「正文里的数字 / 失败证据里的数字」，并明确「修正一个写错的数值」是增补之外的第二个
  例外。数字从**实际输出**里也抽（金额与「300 元上限」通常只出现在模型自己的复述里，
  断言失败描述里只有状态与工具次数）。

  真机（2026-12-02）：提案把 `300` 改成 `200` 并被采纳，随后 5/5 通过（修复前 4/5）。

- **`examples/rsi-ledger`：纯规则形状的陌生工程**。agent 是六行薄壳，规则全在技能里，
  用例是参数化的（一条模板 × N 行 CSV）。缺陷是**规则常量写错**：公司餐饮限额 200 元，
  技能写成 300 元，于是 250 元的单子被误判合规并落账。

- **`examples/rsi-relay`：委派形状的陌生工程**。`rsi-blank` 是单 agent + 一个技能，这里是
  一个接单员 + 两个子 agent，缺陷埋在「其他请求自己答」与技能里「不负责落账」两处。
  用途和第二形状本身一样：证明机制不是靠熟夹具的形状成立的。

### 修复

- **`shrink` 记录的读写形状不一致，简化轮复位从未生效**（`rsi/record/cycles.ts`、
  `store/ingest.ts`）。写入侧是完整状态对象，读侧声明成 `boolean` 并按 boolean 过滤：
  对象被**静默丢弃**，于是 `shrinkStateOf` 读遍历史也看不到任何一次简化轮 ——
  「走过一轮简化轮就复位」这条规则一次都没执行过，连续两次成本被拒之后就永久卡在简化
  轮。而「改一个写错的数字」这类提案字数几乎不变，永远过不了 5% 的缩减门槛。

  两种形状都认（布尔是 0.8.x 之前的写法），PG 那一列照旧存布尔（`shrink.required`）。

- **采纳判据把「通过率涨了」当成「修好了」**（`rsi/verify/verify.ts`）。`--repeat 3` 下
  15 个采样里多过一次就是 +6.7pt，那完全可以只是抽样波动。`examples/rsi-ledger` 上因此
  连续采纳两条提案（都没有任何用例由挂变过），事后 `case draft` 的红绿双跑把它们揭穿：
  修复后绿跑 0/6，原断言照样挂。

  现在要求「有用例由挂变过」，或者涨幅过双比例 z 检验（z ≥ 1.645）—— 与下降侧
  「不显著就不否决」正好对称。

- **抖动豁免不该覆盖「被打到 0」的用例**（`evals/gate/verdict.ts`、`gate.ts`）。豁免此前
  只问「这条用例历史上抖过吗」，不问「这次摔得比历史深多少」。`examples/rsi-ledger` 上，
  一个提案把两条守卫用例从 3/3 打到 0/3 与 1/3，门以 `case_regression_flaky` 放行并采纳，
  账本因此记下一条「已验证」的有害改动。

  判据补一条：候选里 N 次（N ≥ `MIN_SIGNIFICANCE_SAMPLES`）**一次都没过**时，历史抖动
  不再是豁免理由 —— `flaky` 的定义是「同一份资产既过又挂」，一次都没过说明这份资产下它
  根本不成立，那是行为被改掉，不是抖动。只采一次（0/1）时不适用。

- **起草并集里 `expect_tool_counts` 渲染成等号，加载器只认冒号**（`rsi/case/draft-file.ts`）。
  0.8.1 修的是**提示词**里的这一处，渲染侧漏了 —— 带计数的草稿因此必然在解析期整份被拒。

  同一条路上还修了三处：两条 `expect_matches` 合并成一条 OR 正则（模型常把「任一即可」
  写成两行，此前整份草稿作废）；参数化模板的行值自动换成 `{{列名}}`（`expenses.A-201.status`
  → `expenses.{{id}}.status`，此前是拒掉整份草稿，白花一次模型调用）；评测期抛错（例如
  断言要验外部状态但工程没有工具桩）转成 `rejected` 而不是中断整批起草。

- **`wrong_target` 判据读错了字段**（`rsi/detect/attribute.ts`）。此前判
  `routedTo !== expectRoute`，而 `routedTo` 记的是**最终作答者** —— 委派工程里它恒等于主
  agent（主 agent 汇总子 agent 的结论再回复）。后果是每一次**成功**的委派都被写成「派错人」。
  现在读 `subagents`（实际被派到的那几个）。`examples/rsi-relay` 实测：`tech` 派对了、用例
  也绿了，旧判据仍报 `triage != tech`。

- **`rsi case draft` 在多 agent 工程里整个不可用**（`rsi/case/draft.ts`、`draft-run.ts`、
  `cli/commands/rsi/case.ts`）。`runSuite` 拒绝「有多个 agent 但没指定」，而 draft 没把
  `--agent` 透传下去 —— 三个 agent 的工程里这个子命令一跑就停在 `asset.invalid`。
  现在透传，且 `draftsModel` 用被指定那个 agent 的模型。

- **净简化配额现在也数「被成本门拒掉的尝试」**（`rsi/propose/shrink.ts`，缺省阈值 2 次）。
  此前配额只数**落盘**的改动，于是「一条都没采纳、但每轮都在加内容」的历史对它完全透明：
  2026-12-01 连续三轮，草案都在 train 上小赢、在留出集上 token 涨 58.8% / 62.3% 被拒，
  资产一个字没动，`sinceShrink` 与 `growth` 全程为 0，刹车一次都没踩，三轮白烧。
  被拒的尝试不改资产，但**决定下一轮会提什么** —— 不数它，提案器就永远不知道自己被拒过三次。

  两条复位规则是刻意分开的：落盘一条改动 ⇒ 归零（有进展就不算「一直没进展」）；走过一轮
  简化轮 ⇒ 也归零（那是给了刹车一次机会，不是资产变瘦了）。不归零会变成**永久刹车**，
  资产再也长不回去，而下一轮的修复可能确实要补一句话。

  为什么不是「把长度上限定到 1.5 倍」：拿 12 条真机验证记录回测，3 次被采纳的改写分别是
  2.59× / 2.83× / 2.94×，1.5× 会把它们全部拒掉；而被采纳与被拒的补丁在结构上几乎同形
  （都有编号步骤、「只调一次」、「输出三段」），事前机械判据分不出来。长度不是判据。

  真机验证（2026-12-02，`examples/rsi-complex`）：本轮直接进简化轮，一条把
  `skill:refund_policy` 从 153 字改到 150 字的提案**在跑评测之前**被挡下（-3 字，要求 ≥5%），
  省掉一轮留出集；同轮另一条把 `agent:main` 从 176 字压到 105 字，留出集修好 1 条后被采纳。

  `CycleRecord.shrink` 落盘 `costRejects`（缺席 = 旧记录，不能读成 0）。另修一处口径错：
  门结论里 `costDelta: 0` 是**读数**（量过、没涨），不能被 `??` 当成「没有读数」退回 token。

## [0.8.2] - 2026-12-01

两块改动：**远程评测的两个入口命令行不再沉默**，以及**判据生成剩下的三件**
（参数化模板的起草、跨轮失败模式的建议、成立过的改动回灌）。

**第一批：入口提示（一次误判逼出来的）。**

一次**误判**逼出来的改动：远程评测与 RSI 打的是两个不同入口，而这件事只写在
`run/remote.ts` 的接口注释里，用户侧文档没有、命令行也没有提示 —— 于是
「同一份资产、同一个服务」可以得出 14/16（走意图层）与 16/16（直连 `remote.agent`）
两份互相矛盾的结论，两份报告看起来都正常。

### 新增

- `harness eval --remote` 在「配置里写了 `remote.agent`、命令行却没给 `--agent`」时打一行
  提示：点名这次打的是意图层 `<base>/a2a`，而 `rsi --remote` 会强制 `remote.agent`
  打 `<base>/agents/<id>/a2a`，两条入口的通过率不可比，并给出该加的 flag。**只提示，
  不改行为** —— 派单错误只在意图层看得见（`routedTo` 也只有这条路有值），把缺省改成
  直连等于把线上真实入口从评测里删掉。

**「自动产生判据」不再需要人一条一条发起，也不再只会写 `expect_contains`。**

- **批量起草（`rsi case draft --mode <id>`）**：一个失败模式下的**全部**失败用例一次起草，
  逐条独立（任一条被拒不影响其余），退出码按「至少一条 verified」给。此前一次一条，
  等于「这一步仍然有人盯着」—— 而它是「自动产生判据」的定义。数据源是轮次记录里已有的
  `modes`（`cycles.ts` 的唯一读入口新增 `modes` 与 `findFailureMode`），不新开账本。
- **去重**：任务文本指纹与另一条已有用例相同 ⇒ 拒并点名是谁覆盖的；起草出的断言一字不差
  已在用例里 ⇒ 拒。重复用例虚增留出集分母，而统计功效不会因此变好。两条都在**花钱之前**判，
  刻意不做模糊相似度（「看起来差不多」不是判据）。
- **判据形状**：起草提示词按失败类目给模板（`omission` ⇒ `expect_effects` /
  `expect_tool_counts`，误做 ⇒ `expect_tool_counts: 危险工具=0`，`empty_handed` ⇒
  `expect_tools`），并且 `omission` 的草稿若一条状态断言都没有就直接拒、说清该写什么。
  sidecar 记断言类型分布，`rsi case list` 里能看到「这批是不是只会写 contains」。
  类目由 `--mode` 给出，或由修复前的失败描述走**同一个** `classify()` 推出来。

**提案多一种输出形状：最小编辑。**

- 提案可以交 `{"edits":[{"find":"…","replace":"…"}]}`，由 harness 折算成新正文
  （`rsi/edits.ts`）。**落盘形状不变** —— 验证、采纳、回滚、账本仍是全文，新增的只是
  「怎么从 before 走到 after」。三条边界：`find` 恰好出现一次、不许是整篇正文也不许占
  正文一半以上、后一条的 `find` 不许落在前一条的 `replace` 里（自相矛盾）。折算失败整条
  提案被丢，不退回正文解析（那会把坏补丁当成坏改写，错误信息指错方向）。
- **候选段落**（`rsi/region.ts`）：用失败描述里的关键词（优先引号里的原文）在正文里做纯
  规则定位，命中行 ±1 行进提示词。只进提示词、不进判决；定位不到就整节不出现。

**结构优化的第一组可观测读数：委派。**

- `CaseResult` / `RunOutcome` 增 `delegations` / `emptyDelegations` / `delegationDepth` /
  `emptyHanded`，`EvalReport` 汇总成一行「委派：N 次，其中 M 次空手」，`harness eval` 的
  报告里直接印出来并给出排查方向。工具不建 span，所以「子 agent 用过工具没有」只能靠
  `llm.turn` 上的 `tool.input` 事件判（`run/trace-read.ts` 的 `delegationStats`）。
  0.8.0 那个事故（子 agent 拿不到工具 ⇒ 委派永远空手 ⇒ 结构被优化掉）此前在报告里
  **完全不可见**，只能靠人读 trace。
- 归因多一个类目 `empty_handed`：全部委派都空手时归到结构问题，候选表指向那个子 agent
  自己的提示词与工具表（改主 agent 只会让它更努力地空手）。签名里点名是哪个子 agent。

**结构优化补上另一半：受控的「加」。**

`tools` / `businessTools` 此前只许减。那条纪律挡住了「凭空发明能力」，但也让结构优化只剩
一半 —— V-1 的 omission 场景里正确修法是「给 `access` 加 `apply_grant`」，当时只能去改
主 agent 的正文，等于用提示词给结构问题打补丁。

现在能加，但四条同时成立才允许跑评测，任一不满足都在**跑之前**拒（`knobs.ts` +
`knob-add.ts`）：

| #   | 条件                     | 判据                                                                                                        |
| --- | ------------------------ | ----------------------------------------------------------------------------------------------------------- |
| 1   | 这一改会换掉工具表       | 提案写了 `expect_menu_change: true`                                                                         |
| 2   | 名字真的存在             | 现役技能 / 工具桩清单里有它（`nameProblem`）                                                                |
| 3   | 加的是**真的在跑**的资产 | 它在本轮**失败**用例的轨迹里走过（`evidenceProblem`）：agent 看 `subagents` / `routedTo`，skill 看 `skills` |
| 4   | 菜单真的变了             | 候选装配签名 ≠ 基线（`knobUnconfirmed`，**原样复用**，没有第二套口径）                                      |

三处刻意收紧：子 agent 名不能写进 `tools`（委派走 `subagents:`，那不在旋钮白名单内，而写进
`tools` 会被 `activeNames` 静默过滤 —— 正是 0.8.0「委派永远空手」的形状）；退役技能不能加回
去（装配不会变）；没声明过的资产不能加（那是「未声明 = 全部」，加一个是空操作）。

顺带修好一处按长度判的错：`tools: [a, b] → [a, c]` 这种**替换**以前会被说成「与现在完全
相同」，而它是同时纠正「挂错了」的唯一写法。现在按集合判。

提案提示词也补了事实：`tools` / `businessTools` 的「当前值」后面列出「工程里已存在、当前
没挂」的名字。不给这份清单时，模型唯一会写的「加」就是凭空发明。

### 修复

- **全局路由判据只挡了候选侧噪声（B-1）**。分片判据两侧都看，但 `routeAccuracy` 那条此前
  只看候选侧：基线抖过一次（保守口径已把那次算成未命中）、候选恰好干净时，`rc < rb` 反而
  **更容易**成立 —— 噪声把真实下降掩盖掉，是「放过」方向，与「宁可错拒」相反。现在任一侧
  有分歧 ⇒ 这一轮路由不判，理由里明说「路由读数不可判（基线有 N 条分歧、候选无分歧）」。
- **`rsi` 回执的「偏向改 X」与提案目标相反（B-2）**。那一行取的是失败用例**最常经过**的
  资产，而 `omission` 下候选表把主 agent 抬到第一 —— 屏幕说 `skill:escalation`、提案改
  `agent:main`，读的人会去错文件里找问题。标签改成「失败用例最常经过」，并在它确实不同时
  另起一段报「提案目标」。

### 文档

- `docs/evals.md` 新增「远程模式的两条入口：直连 vs 意图层」：两条路径的地址、被测对象、
  `routedTo` 的差别，以及一份实测对照（意图层 14/16 vs 直连 16/16，两条失败用例在两条
  入口下结论相反）。
- `docs/rsi.md` 的「`rsi --remote` 配置」补一条 `remote.agent` 决定入口的说明。
- `docs/rsi.md` 新增「提案的两种输出形状：全文与最小编辑」（含候选段落）与
  「自动产生判据」下的三节（批量 / 去重 / 判据形状）；`docs/cli.md` 补 `--mode` 与退出码。
- `docs/evals.md` 新增「委派读数：结构坏了，通过率看不出来」。
- **`CHANGELOG` 的 0.8.1 节有两处订正（B-3、B-4）**：其中一句引述与清单原文相反
  （清单写的是「装配期不报错」，实际边界是 agent 的 `tools` 静默过滤、技能自己的会抛）；
  并在节首标明「这条是**加载行为变化**，`^0.8.0` 会自动拉到」—— 按语义化版本它本该是
  0.9.0。`docs/operations.md` 补「什么算 breaking」三条判据，别每次现议。
- `docs/rsi.md` 新增「受控的「加」：只加已存在的，且要有失败证据」（四条前置各在哪判、
  为什么「走过」是必要条件、三处刻意收紧）；L2 表格与「三条细则」按新语义改写，
  `docs/cli.md` 的 `--knobs` 说明同步。
- `AGENTS.md` 的 RSI 不变量从七条变八条：**加能力只准加已存在的**（附四条前置的位置与
  「不许放宽成『模型觉得该有这个能力』」的理由）。
- `docs/assets.md` 补「待拍：子级未声明时，继承父级还是拿全部」：两种选择的代价写清，
  语义反转留到单独的 minor（B-5）。现状「未声明 = 全部」**不是 bug**，0.8.1 只是去掉了
  那半个静默。

### 新增（第三批：把上一版列进「未做」的三件事做完）

- **参数化用例（`variants`）的起草**。此前明确拒（`case-draft.ts` 的那条 skip）。现在：断言
  写回**模板**（行没有自己的文件），红跑只跑**出事的那一行**（判别力由它承担），绿跑跑
  **全部数据行**（模板断言对每行生效，`passed === samples` 让「全过才算绿」不用改判定）。
  多一条普通用例没有的拒绝理由：把这一行的具体值（订单号、金额）写死 —— 那种断言在这一行
  上红绿都对、换一行永红，会把参数化用例悄悄退化成一次性用例。判法是机械的（这一行独有的
  单元格值出现在断言行里），提示词里同时给出列名与 `{{列名}}` 写法。草稿带 `variants`
  （起草时绝对路径，`promote` 改回相对 `evals/`）；同一模板的多行只起草一次。
- **跨轮失败模式聚合**（只建议，不是判据）。`rsi` 回执用 `cycles[].modes` 往前数连续轮次，
  同一个模式 id 连续出现就报「N 轮：<id> → `rsi case draft --mode <id>`」。刻意不进判决：
  同一签名一直在说明这轮没碰到它，做成门会让人在最该继续试的时候被迫停手。`modes` 缺席
  （老记录）不截断也不计入，`modes: []`（跑过、没失败）截断；下限 2 轮。
- **成功 diff 回灌提案器**。与 `lessonsOf`（试过但没成立）配成两半：提案前读 `realized` 的
  改动，取最近 3 段、按目标资产过滤后最多给 2 段，进提示词的是**变更片段**（`diff-hunks.ts`，
  `-`/`+`/`…`）而不是整份正文。`dropped`（dry-run 的「本会采纳」）刻意排除。回执与轮次记录
  多一个 `successesConsulted`（与 `historyConsulted` 同一套三态）：两段是相反方向的软化，
  合成一个数会让「只看到失败史」与「两条都看到」长得一样。

### 修复

- **「成立过的改动」会把已经回滚的改动算进去**（真机复跑发现的）。账本是 append-only 的，
  一次「采纳 → 人工回滚」会留下两条记录，而 `successesOf` 只看 `realized` 那一条的 gate
  结论，于是同一处改动同时出现在两段提示词里：教训段说「别再这样」，成功段说「这样行过」。
  2026-12-01 在 `examples/rsi-complex` 连跑两轮时暴露：第一轮采纳的 `p-1796104134808-1`
  在 5 分钟后被回滚，下一轮仍报「参考了 2 段成立过的改动」，其中一段正是被撤掉的那条。
  现在按 `proposalId` 排除回滚过的条目（同一份账本：修复前 2 段，修复后 1 段）。

### 未做（以及为什么）

- **判据生成器自己的闭环**：这次补的三件都在「怎么产生判据」这一侧，但「新长出来的判据
  抓住了几次真回归」仍只能靠人读账本。要做成读数需要给每条用例记来源（哪一轮、哪个提案），
  那是 `EvalCase` 的又一次设计改动。

### 测试

1222 通过（`offline-e2e` **55/55**，覆盖率 94.05 / 84.46 / 93.48）。

- `tests/successes.test.ts` 新增 1 条（回滚排除）：同一 `proposalId` 先兑现后回滚 ⇒ 不进
  「成立过」。反向验证：去掉按 id 排除，这条红（1 条）。
- `tests/rsi-case-draft.test.ts` 新增 6 条（参数化）：模板身份进 `EvalCase`；红跑一行 / 绿跑
  全部行 ⇒ verified 且草稿能展开；写死这一行的值被拒并给出占位符；同一模板两行只起草一次；
  绿跑里有一行不通过 ⇒ rejected 且失败描述点名是哪一行；`promote` 后 `variants` 变回相对路径、
  用例文件里不含本机绝对路径。四条反向验证：关掉写死检查 / 绿跑只跑那一行 / 关掉模板去重 /
  去掉相对路径改写，分别 1、2、1、1 条红。
- `tests/mode-history.test.ts` 8 条：连续两轮才报、单轮不报、中间绿过就断开、中间夹老记录
  继续数、最后一轮没有它就不报、多条按轮数排序、「只是建议」的措辞与可执行命令。
  两条反向验证：老记录改成 `break`、缺席改成 `continue`，各 1 条红。
- `tests/successes.test.ts` 11 条：`changeHunks` 的单处/两处/无改动/截断；`successesOf` 只认
  realized、只改 frontmatter 的跳过、按时间取最近 N 条；提示词那一段的三条约束，以及
  `renderPrompt` 里正负样本同时在场。两条反向验证：把 `realized` 放宽成「非 unverified」、
  去掉空片段跳过，各 1 条红。
- `tests/architecture.test.ts` 又逼出两次拆分：`case-draft.ts` 的模型调用与跑分搬进
  `case-draft-run.ts`；`propose.ts` 的机器守卫（空正文 / 没改动 / 超长 / 交了 frontmatter）
  搬进 `sane-proposal.ts`。

- `tests/report-route.test.ts`：基线侧有分歧 + 候选干净 + 准确率下降 ⇒ 不否决、理由含
  「不可判」。改回只看候选侧，这条红。
- `tests/cli-render.test.ts`：`omission` 下「经过」与「提案目标」是两个数、标签不混。
  改回只打 `targets[0]`，这条红。
- `tests/rsi-case-draft.test.ts`：批量起草（3 verified + 1 skipped）、去重（点名覆盖者 /
  断言已存在）、`omission` 只写 contains 被拒、提示词按类目给模板、sidecar 记分布。
  删掉覆盖检查 / 类目模板，各有一条红。
- `tests/propose-edits.test.ts`：edits 的六条边界 + 走 `propose` 之后 `patch` 仍是全文 +
  定位不唯一时跳过；区域定位的正例与「定位不到返回空」。去掉 edits 入口，两条红。
- `tests/delegation.test.ts`：「子 agent 有工具 ⇒ 不算空手」「没工具 ⇒ 空手并点名」
  「委派链深度」「报告印出空手提示且给工具后消失」「`empty_handed` 归因与候选表」。
  把空手计数写死成 0，这条红 —— 它本身就是 0.8.0 那个 bug 的回归守卫。

- `tests/knob-add.test.ts`（29 条）：名字这一层（现役可加 / 退役拒 / 子 agent 名拒 /
  发明拒并摊开清单）、`validateKnob` 有清单可加、无清单退回只许减、替换合法、四条前置各
  一条拒因、「只减不看证据」「净变化为零」两条边界、「给子 agent 加一个桩装配签名真的变」
  （条件三不是空话）、回滚把加的那一项摘干净、提示词里的「还能加什么」（不传清单就不出现、
  未声明时说「没有可加的」）。四条前置逐条做过反向验证：把
  `nameProblem` / `evidenceProblem` / `expectMenuChange` 判断 / `sameSet` 装配签名比对
  各自放宽一处，分别 6 / 2 / 3 / 1 条红。
- `scripts/offline-e2e.mjs` 新增 5 段（50 → **55**）：假端点多了 `--need-tool <name>`
  （菜单里**有**这项才答得出校准标记，与既有的 `--menu-marker` 互为加减两个方向），
  场景是「入口不挂技能、只委派；`access` 少一个桩」—— 不存在的桩名被拒、没写
  `expect_menu_change` 被拒、加给本轮没走过的 `spare` 被拒、真的加上后被采纳
  （签名没变的话 `accept` 自己会拒）、回滚把 frontmatter 还原。把 `knobBlocked` 里的
  `addBlocked` 一行关掉，第 1、3 条红。
- `tests/cli.test.ts`：新增 5 条（3 条纯函数断言 + 2 条真子进程，其中一条证明提示真的会
  打到 stderr、另一条证明带 `--agent` 时不打）。去掉 `warn(entryNote)` 那一行，子进程那
  条会红。
- `tests/rounds.test.ts`：新增 1 条，锁「`repeat` 经 `tuningOf` → `runRounds` → `runCycle`
  → `runSuite` 真的采 3 次」（`samples: 3` / `passedSamples: 3`）。这是 `--knobs l3`
  （换模型要求 `--repeat ≥ 3`）的前提，任何一环漏传都会让 L3 悄悄变成不可用。把基线那次
  `runSuite` 的 `...pickTuning(opts)` 删掉，这条会红。

## [0.8.1] - 2026-12-01

> ⚠️ 本节含一条**加载行为变化**：`tools` 里引用不存在的技能，从「静默过滤」变成
> 「加载期拒载」。`^0.8.0` 的区间包含 0.8.1 ⇒ 任何人 `npm update` 就会拿到它，
> 而工程可能因此起不来。按语义化版本它本该是 0.9.0；这条留在 0.8.1 是因为已经发出去了，
> 补一句在这里，让升级的人先看到它。判据见
> [`docs/operations.md`](./docs/operations.md#什么算-breaking)。

本轮来自两轮代码审查的缺陷清单（0.7.2 一轮、0.8.0 一轮），八条逐条修。每条都先读代码
确认，其中两条与清单的描述有出入（见文末「与清单的偏差」）。

### 修复

**两条 P1：RSI 会拿「抖动」当判决，或者拿「常数」当证据。**

- **`routedTo` 在重复采样下取单样本，而路由下降是硬否决（H-1）。** `aggregateSamples`
  里技能/子 agent 走并集、环境事实走「全样本一致」，只有 `routedTo` 取代表样本 ——
  而代表样本是**失败优先**的那一份。于是 `--repeat 3` 下一条用例 2/3 派对了，写进报告的
  是派错那次：路由准确率 100% → 0%，`routeDropNote` 无条件否决整条提案。根因是一条只对
  规则式路由成立的断言（`route-slices.ts` 的注释写着「路由是确定性的」），而真实的意图层
  是 LLM 派单。现在：全一致写该值，不一致写多数派 + `routeDisagreement`（平票按字典序，
  保证同一批样本聚两次得到同一份报告）；命中按**保守**口径（有分歧的那条不算命中）；
  **判决只认没有分歧的下降**，有分歧的单独报一句、挂在拒绝理由后面（`；另注：…`），
  与 `case_regression_flaky` 同一条纪律。
- **L1 `description` 的前置只查「有 route 用例」，本地 runner 下是假可观测（H-2）。**
  本地 runner 每条都写 `agent: this.agent.name`，于是 `routeAccuracy` 是个与描述无关的
  常数 —— 前置通过、门放行、账本写「已验证」，而改动对真实路由的影响一个像素都没测到。
  现在 `CaseRunner` 多一个能力位 `routeObservable`（本地 `false`、远程 `true`），随报告
  落盘；`descriptionEvidence` 在 `false` 时直接拒，文案按运行模式分开说，不再给本地用户
  指一条死路（「写一条 `route:` 再开 l1」）。

**两条 P2：权限被委派放大、草稿的批次号会过期。**

- **子 agent 未声明 `businessTools` ⇒ 拿到全部业务工具（H-3）。** 「未声明 = 全部」对
  「安静地少挂一个工具」是对的，叠上「不继承」之后在权限这个语义上产生反向效果：父级
  收得越紧，未声明的子级越宽，而且完全静默。加载期现在为这个组合说一句话
  （`AssetSet.warnings`，`assetsOf` 打印），装配行为**不变**（子级仍拿全部）—— 语义
  反转要单独评估，这一版只把静默的那一半去掉。
- **草稿的 `phase` 在起草时写死，promote 不重算（H-4）。** 起草与提升之间可能隔几小时，
  中间另一份草稿先被提升并被用掉；写死的号让新用例挂着一个**已经消耗过**的批号 ——
  它从此不参与验证，而「还剩几批」还会提前见底。现在起草只写 `split: holdout`，
  批次号在 `promoteDraft` 里按当时进度分配并写回（`stampPhase`）。
- **绿跑只验新断言，promote 落的是并集（H-5）。** 判别力确实该只由新断言承担，但
  「这条用例最终长什么样」是并集，而并集从未被绿跑验证过：原断言若在新资产上仍不成立，
  提升后立刻红，账本却写着「已验证」。现在绿跑跑并集（红跑仍只跑新断言）；被拒的草稿
  留回「只有新断言」的形态，人要改的是那几条。

**三条 P3：已知边界与诊断。**

- **L3 换模型不校验是否在价格表内（H-6）。** 未定价 ⇒ 报告没有 `$`、成本门退回 token、
  `--max-cost` 不生效，而 L3 恰恰是最该按钱看的档位。现在 `knobBlocked` 的 model 分支
  要求目标模型有单价（`unpricedHint`），缺席（库用户/老夹具）按「不知道」放行。
- **`tools` 里写不存在或已退役的技能 ⇒ 装配静默丢弃（H-8）。** 装配期对 agent 的 `tools`
  是按「未退役的技能名」过滤，写错一个名字的症状是「模型看不见这个能力」，报告里只表现
  成「模型不会用」；更贵的是 L2 提案「减掉这一项」时装配签名不变，跑完一整轮才被判
  「改动没生效」。现在加载期解析：**不存在的名字直接拒**（点名可用清单）；**已退役的**
  不算错（消融采纳后 `tools` 里留着它是既有语义）但给一条警告，且 L2 提案要减的目标若
  已退役会在**跑之前**被拒（省一整轮钱）。
- **桩写进 `tools` 是另一回事**：它挂在 `businessTools` 下，那一行不生效但能力仍在
  （缺省就是全部）—— 所以只警告，不拒载，文案说清它归谁管。

### 迁移

三条会让既有工程的读数或加载行为变化：

1. **`tools` 里写了不存在的技能名 ⇒ 加载失败**（H-8）。以前是静默丢弃，所以任何历史
   笔误现在都会浮出水面，报错里给出可用清单。把那一项删掉，或者补上对应的技能文件。
2. **本地跑的报告从此带 `routeObservable: false`**，`--knobs l1` 改 agent 的 `description`
   在本地会被拒（要验请用 `--remote` 指向会派单的服务）。技能侧的前置（`skillHits`）
   不受影响。
3. **草稿的批次号改在 `promote` 时分配**（H-4）。已经躺在 `_drafts/` 里的草稿带的是旧号，
   提升时会被改写 —— 不需要手动处理，但 `rsi case list` 里看到的内容可能与提升后不同。

`routeDisagreement` 是新字段，老报告没有它 ⇒ 按「一条都不分歧」处理（老报告本来也没有
`--repeat` 的路由读数可言）。

### 测试

1091 → 1121 通过（新增 `tests/aggregate-route.test.ts`、`tests/rsi-case-promote-phase.test.ts`
与 8 组扩写）；`node scripts/offline-e2e.mjs` 50/50。每条修复都做过反向验证：把实现改回去，
新增的测试必须红（H-1 红 3 条、H-2 红 1 条、H-3/H-8 红 3 条、H-4 红 3 条、H-5 红 1 条、
H-6 红 1 条）。

### 与清单的偏差（读代码后发现的两处）

- **H-8 的「已退役也拒载」会打断消融流程。** 消融采纳写的是 `retired: true`，并不会清理
  别处 `tools` 对它的引用 —— 拒载会让一个刚被采纳的消融工程下一次加载就炸。改成「未知
  名字拒、退役名字警告 + L2 提前拒」，代价从「花一整轮」降到「跑之前一句话」。
- **H-8 的另一个前提需要收窄**：清单原文写的是「`tools` 里引用不存在的技能，**装配期不报错**」。
  实际边界更细，而且**清单指出的静默位置是对的**：**agent 的** `tools` 确实被
  `activeNames` 静默过滤（`run/tools.ts` 的 `skillsOf`），**技能自己的** `tools` 则会抛
  （`buildSkillTools` 的 `asset.missing`）。所以不能把「不报错」推广到技能上 —— 静默
  只发生在 agent 那一侧，而那正是当时看不见的那个故障。

## [0.8.0] - 2026-12-01

### 修复

**子 agent 一个业务工具都拿不到，于是「多 agent 结构」在优化里被自己抹平。**

`buildTools` 之前只把工具桩挂到 run 根与技能子循环，`buildAgent` 的 children 里没有桩。
后果不是「少给了几个工具」，而是**委派永远空手**：`access` 没有 `apply_grant`，把活交给它
什么也做不成，入口为了把事办成只能自己干。0.7.2 的真机记录里那条现象（采纳后
`agent:access` / `skill:policy_faq` 的命中全部消失）就是这个形状，当时归因成「RSI 把结构
优化掉了」，实际是**结构本来就没有功能**。

同时修两处配套的错：

- **技能子循环里的桩来自「调用它的 agent」**。此前所有技能共用一份「全部桩」的装配，
  于是范围收窄只对入口生效，委派一次就绕回全量。
- **回滚会把数组字段整行删掉**。`oldSettings` 只记标量，`tools` / `businessTools` 在磁盘上
  是数组 ⇒ 记不下来 ⇒ 回滚按「原来没写」删掉这一行，agent 从此挂全部技能。

### 新增

**`businessTools` —— 角色边界终于能在评测里表达。**

```md
---

name: access
tools: [grant_step] # 能委派给谁
businessTools: [apply_grant] # 能调哪些业务动作
---
```

语义与 `tools` 同一套：**未声明 = 全部**（缺省必须安全，安静地少挂一个工具的症状是模型
说「我没有这个能力」，那句话在报告里长得像「模型不行」）、声明了 = 精确清单、`[]` = 一个
都没有。两条刻意的约束：**不继承**（子 agent 用自己那份）、**加载期校验名字**（写错一个
不会报错，只会安静地少一个工具）。

两个面分开的理由：`tools` 回答「能委派给谁」（组织结构），`businessTools` 回答「能调哪些
业务动作」（权限体系）。合成一个字段等于要求改权限的人去审组织结构。

**`assemblyHash` —— 装配签名覆盖委派层。**

上游只在 run 根记菜单签名（子循环不开 run 根），所以「给子 agent 减一项」在它上面**一动
不动**，而 L2 门槛正是「声明菜单会变，签名却完全相同 ⇒ 拒」—— 结构改动落在委派层时，一轮
正确的修复会被判成「工具表没变」。现在 harness 自己算整棵树（根 + 每个子 agent + 每个技能，
含桩的入参 schema），落进每条用例与每轮报告（`assemblyHashes`）；`--knobs l2` 的门槛改读它，
`harness eval --compare` 也会显示，并在「根菜单没变、装配变了」时点明改动在委派层。

**RSI 的 L2 旋钮多一个落点：`businessTools`（只许减）。** 同一个前置条件（显式声明菜单会变、
基线有装配签名），同一个判据（跑完核对签名真的变了）。

### 示例

`examples/rsi-knobs` 重写：入口 `businessTools: [queue_import]`（越界的批量通道）、`access`
只拿 `apply_grant`、`dataops` 只拿导出两步需要的两个桩、权限矩阵只写在 `ops_handbook` 正文里
（没有「查一下就有」的捷径工具，否则 L1 无活可干）、`account_faq` 是它的竞争者。

真机（deepseek-v4-flash）：基线 11/12，一轮 `--knobs l2` 采纳一条 `agent:triage` 正文改动
（+12.5pt，留出集 4/4 通过），随后 `rsi revert` 回滚，示例保持「有洞」状态。**L2 的减法在
这个工程上没有拿到真机收益**：模型从不为批量请求走那条导入通道，减掉它通过率不变 —— 门槛
如实拒了这类提案。机制由单测与离线 e2e 覆盖（新增「减掉业务工具被采纳并写回 frontmatter」
一段）。

### 测试

1091 通过 / 覆盖率门禁不变；离线 e2e 50/50。新增 `tests/business-tools.test.ts`（范围规则、
不继承、加载期校验、装配签名对委派层敏感而对正文不敏感）。

## [0.7.2] - 2026-12-01

### 修复

**手写提案说不出「这一改会换掉工具表」，于是 L2 的人工入口是条死路。**

`--knobs l2` 放开 `tools`（只许减）之后，`knobBlocked` 要求提案显式声明
`expect_menu_change: true`——没有这句就分不清「改动没生效」与「改动生效了但结果不可比」。
模型那份走 frontmatter，能写；而手写提案走 JSON，`readProposal` 的白名单里**没有这个键**，
写了直接退出码 2，不写就被门槛拒。两条路都到不了验证环节：人工根本提不出一个能过 L2 的
`tools` 改动，而那正是最需要人判断的级别（减哪个能力会掉哪些用例，机器看不出来）。

现在 `readProposal` 接受顶层 `expectMenuChange`，**只接受 `true`**（`1` / `"yes"` / `false`
都是配置错，不是「差不多」），并复用 `parseProposalBody` 的同一条纪律：声明了菜单会变却
没改 `tools`，这句声明是假的，直接拒。

### 新增

**`examples/rsi-knobs` —— 结构旋钮的考场，以及一次否证。**

`rsi-complex` 的失败全在正文里（该做的动作没做），修法只有「补一句约束」。它验不到
另外三档改动：`description`（L1）、`tools`（L2）、`model`（L3）。新工程把失败源搬到
**菜单**上，并配了三条必须的设计约束：入口 agent 声明 `tools: []`、`policy_faq` 被
`r07` 正向依赖（减错了立刻回归）、留出集与训练集同形状。

`tests/examples-rsi-knobs.test.ts` 把「装置有没有坏」钉成 8 条断言——实验装置坏了的
症状不是跑不起来，而是跑起来了但结论不可用（桩名拼错一个字、`expect_effects` 断言了
没有桩会写的键，都会让下一次真机跑的钱白花而没人发现）。

**真机结论与设计意图不一致，而这件事本身是要记下来的。** 三轮（10/12，$0.15）里
**一次 L2 提案都没有**，根因是装配语义：`buildTools` 把 `stubTools` 无条件挂到每个
agent 上（`src/run/tools.ts` 末尾，「业务工具是环境，不是可选能力」）。于是入口
`triage` 手里本来就有 `apply_grant`，既不需要委派也不需要 `bulk_import`——直接调桩
就把事办了。连带的两个现象：采纳之后 `agent:access` / `skill:policy_faq` 的命中全部
消失（**RSI 把多 agent 结构优化掉了**，因为门只认通过率与 token），以及三轮的归因
都是 `tool_misuse` + 「没有任何资产被命中」⇒ 只能改主 system 的兜底路径。

所以「`tools` 只许减」的机制与门槛是好的（离线 e2e 验了门槛、采纳、菜单签名核对），
但它**需要「目标只能经由技能达成」才谈得上收益**：桩按 agent 隔离，或执行需要技能才能
拿到的凭据。当前语义下这个旋钮几乎没有可自然触发的场景——工程保留成现在这样，作为
一个可复现的否证，而不是一个「跑通了」的样板。

**它也记录了一个本地测不了的档位**：`description` 对 agent 的外层作用是意图路由，而
本地 runner 的路由恒等（`--agent triage` ⇒ 每条用例都派给 triage）。写 `route:` 用例
只会让 `routeAccuracy` 恒为 0%，改描述也不动一个像素——那不是「可观测」，是**假可观测**，
门会放行一份什么都没证明的报告。所以该工程不写 `route:` 用例（agent 的描述在**委派**
层面仍然可测——父 agent 看到的是子 agent 的描述——测不到的是「这次 run 该由谁接」）。

**两条判据 bug 是基线跑出来的，不是推演出来的**：`r03` 原本要求「撤销实习生组在
production 的权限」，而矩阵里实习生组本来就是 `none`——模型答「无需操作」是对的，
断言却要求 `applied`；`hold02` 同理。判据与事实不一致时，基线的「失败」是判据的 bug，
RSI 会去修一个不存在的问题。两条都已改成当前确有该权限的组合。

### 测试

离线 e2e 补两段（`scripts/offline-e2e.mjs`，49 条场景）：

- **L2 门槛**：没写 `expectMenuChange` 的 `tools` 改动被拒，且源文件一个字都没动；
- **L2 采纳**：声明了、菜单真变了 ⇒ 完整两遍评测 + 回归门后写回 frontmatter；
- **L3 门槛**：换模型的提案在 `--repeat` 缺省（1）下被拒。

假端点为此加了 `--menu-marker`：回答**依赖菜单本身**（工具表里还有 `distractor` 时不给
校准标记，减掉才给）。这是假端点上唯一诚实的做法——真实的机制是干扰能力把模型引向
不作为，而假模型没有「被引偏」这回事。

## [0.7.1] - 2026-11-30

### 修复

**「该做没做」是一个可命名的失败，不再被扔进 `unknown`。**

真机（2026-11-30，`harness-rsi-complex`）一条用例说了「已为你办理退款」，而
`invoices.INV-1002.status` 仍是 `unpaid`。这个形状此前没有任何分类认领它：失败文本
`外部状态 "…" 是 "unpaid"，期望 "pending_refund"` 不匹配任何归一化规则 ⇒ `unknown`，
而 `unknown` 排序垫底，于是它连提案都没进。两轮提案都在改它走过的那个技能的措辞，
状态一次都没变。

新增 `omission`，签名按**字段名**归一（`外部状态没改:status`），所以换一张发票号、
换一个客户、换语言都不影响聚类 —— 训练集 b02 与留出集 hold01 因此聚成一个 count=2
的模式，而不是两条各自为战的单例。

刻意不认「外部状态里没有 X」与「无法验证」：那两条是判据/环境配错（桩没写这个键、
或没报世界快照），不是 agent 的错，仍然留在 `unknown`。

**「先修结果，再省成本」这条原则，现在真的体现在排序上。**

失败模式排序原先只有两个键：用例数降序、然后按模式 id 字典序。而 id 是
`<kind>:<签名哈希>` —— kind 前缀恰好是字母序，于是 `struggle:` < `unknown:` <
`wrong_answer:` 天然成立。默认 `maxModes` = 3 的一轮里，三条过程挣扎占满全部名额，
两条真正的结果失败一次都没被提过。

平票时改按修法价值排：结果错（答错 / 该做没做 / 工具用错 / 工具抛错）> 跑不完
（绕圈 / 超预算 / 上下文爆 / 未收尾）> 过程挣扎 > 归因不明。用例数仍是第一键 ——
一次改动的杠杆大小不该被这条压过。**id 是标识，不是排序偏好**。

**候选表遇到 `omission` 时，先改有决策权的那份提示词。**

原先的规则是「技能/子 agent 在前，主 agent 永远最后」，理由是影响面小优先。这条规则
回答的是「谁产出了这段输出」，但该做没做要问的是「谁有权决定做不做」：退款没落地时，
走过的技能只是被咨询过「这单能不能退」，它没有执行权；缺的是决策者提示词里
「必须调工具落地，不能只在回答里承诺」这句话。所以 `omission` 把主 agent 提到第一，
其余 kind 保持窄优先。

### 实测（不是估算）

同一工程连跑三轮，前两轮（改之前）4 个提案全被拒或指错人；改之后：

|        | 原归因                              | 现在                                            |
| ------ | ----------------------------------- | ----------------------------------------------- |
| 模式   | `unknown`（排最后，没进提案）       | `omission`（进 top-3）                          |
| 目标   | `skill:refund_policy`（走过的技能） | `agent:main`（决策者）                          |
| 训练集 | 两轮都没动 b02                      | 修好 b02，+12.5pt，token −27.4%                 |
| 留出集 | —                                   | **3/4 → 4/4**（换发票、换客户、换语言同一形状） |

代价是同一轮也暴露了它自己的盲区 —— 但验证方式本身就错，见下。

### 一次自我更正：三次采样之后，那条「回归」不成立

初版记录写的是「这次改动让 b03（大额先读政策）跳过了 `read_policy`，单采样的门放过
一条真回归」。补跑 `--repeat 3` 后要改口：

| 资产                     | b03 | 读数                   |
| ------------------------ | --- | ---------------------- |
| 采纳前（`2f8d500a0d19`） | 3/3 | 每次都在大额之前读政策 |
| 采纳后（`606722663ed7`） | 2/3 | 三次里有一次直接登记   |

而 3 次采样的 95% 区间是 **43.8%–100%**（`passRateLow` / `passRateHigh` 就在报告里）
—— 这点差异分不出「退步」与「温度」。它真实的状态是「偶尔会跳过政策」，而单采样两次
跑出相反结论（先 PASS、后 FAIL）正是抖动的样子，不是回归的样子。

所以正确的教训不是「门该更严」，而是两条：

1. **`--repeat ≥ 3` 判的不是「过没过」，是「这条结论是不是抖动」。** 同一条用例在
   单采样下前后给出相反结果，第一次就该被当成可疑，而不是当成证据。
2. **拿单采样去断定「我引入了一条回归」是过度解读。** 要这么说，得先有采纳前的多采样
   基线 —— 这个工程里没有。补跑那一轮的三次采样顺带把整个工程推到 12/12（`omission`
   修好后 b02、hold01 都是 3/3），闭环到此没有可修的了。

### 测试

新增 `tests/rsi-omission.test.ts`（9 条）：分类与签名归一、跨用例聚合、判据/环境错
不算 omission、「同时答歪又没落地」按事实判、平票排序（复刻真机那五个模式）、
用例数仍是第一键、候选表三种情形（提到最前 / 其余 kind 不动 / 已在表里就抬不重复）。
共 1064 条全绿。

### 新增

**`examples/rsi-complex` —— 一个闭环真的有活干的可复现工程。**

3 个 agent（意图相近，才有抢流量）、4 个技能（含两个干扰项，`tools` 才能被观测）、
4 个工具桩（含 `effects` 与时间推进，才分得清「说了退款」与「真退了」）、12 条用例
（8 train + 4 holdout，失败形状跨集合同形）。基线 9/12，其中 b02 与 hold01 是同一种
「该做没做」的训练集/留出集各一条 —— 上面那三处改动就是在这里被撞出来的。

它存在的理由：单 agent、无工具、纯文本的任务对前沿模型是 16/16，闭环空转。判据怎么
设计（别用 token、别把 `12,800` 判成 `12800`）也一并写在那里了。

## [0.7.0] - 2026-11-30

### 新增

**结构旋钮：RSI 从「改措辞 + 拧 4 个数值」跨到「改结构」，每级都带前置条件。**

`--knobs l1|l2|l3` 逐级放开 `description` / `tools`（只许减）/ `model`。分级不是审美，
是风险不对称：提示词改坏了回归门立刻红、回滚一条命令；而结构改动同时挪动菜单签名、
成本基准与意图路由 —— 判据弱的时候，一次「验证通过」的结构改动会把闭环推得很远，
而账本上写的是「已验证、已兑现」。

所以每级的前置条件都判在**跑评测之前**（跑完再看门，那一轮的钱已经花了）：

- L1 `description`：agent 要基线里有 `route` 用例，skill 要这一轮 `skillHits` 里真有它。
  agent 的 description 是意图路由的**唯一**判据，没有 route 用例时「通过率不变」什么都
  证明不了，而真实影响是下一次线上请求被派给了别人。
- L2 `tools`：提案必须显式写 `expect_menu_change: true` 且基线有菜单签名；跑完还要核对
  候选签名**真的变了**（没变就不能把通过率差归因到删掉的那个技能）。
- L3 `model`：`--repeat ≥ 3`。n<3 分不出「模型差异」与采样噪声，而换模型让整条成本基准失效。

权限只有一处：提案边界按本轮 `--knobs` 判（写了超级别的键 ⇒ **整份拒**，不是忽略那一半），
补丁落盘按 `MAX_KNOB_LEVEL` 判 —— 否则「`--knobs l2` 提的提案、默认参数 accept」会得到
两个结论。`tools` 在没声明过的资产上不许减：那种「减一个」的真实语义是「从此不再跟随
技能目录」。

**报告带按 `route` 的分片：流量转移时全局通过率可能持平甚至更高。**

改 description 的坏形状正是流量在 agent 之间转移 —— 全局数字只回答「有没有变差」，
分片才回答「谁被抢了」。`EvalReport.routeSlices` 按 `route` 给出逐条用例数与通过数，
分片下降**会否决**并点名是哪个 route、掉了多少。总分由分片派生（同源），不会出现
「总分说没变、分片说掉了」。

**`rsi case draft`：让一次修复自己长出判据。**

瓶颈一直不是改，是判据 —— 每出现一种新失败形状，都得先有人想到一条能区分它的断言。
这条命令把起草交给模型，采纳交给机器：**红绿双跑**（草稿在修复前的资产上必须失败、
修复后的资产上必须通过）是唯一判据。

起因是 `harvest` 那个坑：trace 记的是**实际行为**，不是正确行为 —— 照着失败 trace 起草，
模型会写「它当时说了 X」，而这类断言在修复前也是绿的。一条永远通过的死用例对 RSI 是
负资产：它会掩盖真回归。四条拒绝路径各自有理由落进 sidecar：用例在修复前就通过（跳过，
0 次模型调用）、起草格式跑偏（拒这一条，不拖垮整批）、草稿修复前就绿（无判别力）、
修复后仍红（写过头）。

草稿落 `evals/_drafts/`（加载器跳过 `.` 开头的目录）⇒ 天然不参与判决；`rsi case promote`
只认 verified，合并成**并集**断言（原断言一条不许丢）后转 `split: holdout` 并分配下一批
`phase`。promote 不做成 draft 的自动尾巴 —— 那条尾巴会让模型写的断言直接变成判据，而
判据是闭环里唯一不允许自产自用的东西。

### 测试

新增 68 个单测（结构旋钮 42、起草与红绿判定 26）与 4 条路由分片用例；离线 e2e 补两段
真 HTTP 场景：`--knobs l1` 的 description 真的写进 frontmatter 且可整份回滚、`rsi case draft`
的红绿双跑与「照抄实际行为被拒」各走一遍（假端点故意抄一次修前的原话），外加 promote
前后的判定集条数对照。

## [0.6.9] - 2026-11-30

### 修复

**门与报告用两把尺子量通过率：`--only` 下 `--repeat` 白开，单条退化被平均掉。**

报告的 `passRate` 一直是样本级（`Σ passedSamples / Σ samples`），而门里「只比交集」
那条路径算的是用例级比值 —— 同一次运行，全集涨了、交集不变，而后者才是被用来判
退步的数。给 `--repeat 3` 开了钱，却只在其中一条路径上兑现。

- 通过率高低**一律样本级**（两边都有逐条采样数时），交集路径同样；显著性检验也不再
  因为「只比交集」整条拒绝计算，而是按交集算
- 新增 `GateResult.sampleRegressions`：样本级下滑、但**没过半判定**所以布尔没翻的用例
  （「3 次全过 → 3 次过 2 次」）。不否决（n=3 分不出 100% 与 67%），但写进理由与字段 ——
  这类退化在汇总里只值 2pt，此前哪里都不出现，报告读起来像什么都没发生

**判「显著」的采样下限从 2 提到 3。** `--repeat 2` 能算出一个 z 值，但它撑不起
「不显著 ⇒ 没问题」：每条用例只有两个观测时，一条 2/2 → 1/2 就让汇总掉 3pt，而同一
条用例的两次采样并不独立，z 检验的独立性假设恰好在这个尺度上最站不住 —— 方向是
**更容易把真退步判成噪声**，与门「宁可错拒、不可放过」的取舍相反。n=2 仍然放行
（不误杀），但理由里不再给 z 值，如实写「低于下限 3」（`MIN_SIGNIFICANCE_SAMPLES`）。

**提案器会写这个工程里不存在的工具名 —— 因为它从没被告知工具表里有什么。**

系统提示词只写了「不许假设有新工具」，于是模型写 `draft_report`（不存在）、漏掉
`lookup_invoice`（存在）：读起来是一次合理的改写，跑起来必然失败，而失败原因
（「该调的工具没调」）看起来像它没理解任务。

- 新增 `src/rsi/toolkit.ts`：按装配期的真实规则算「这个资产能用哪些工具」——
  agent 写了 `tools` 就只给写了的，没写就是全部技能（`run/tools.ts` 的缺省语义），
  外加 subagents 与工具桩；技能侧是「可委派的子技能 + 工具桩」；退役技能不算
- 提示词新增一节「这个资产实际能用到的工具（只有这些）」，附来源与后果：清单之外的
  名字调不到，写了只会让用例失败。清单为空时明说「一个都没有」，免得它写「先调用
  工具查一下」

## [0.6.8] - 2026-11-30

### 修复

**远程多轮用例读不到任何工具读数：断言会把「它第 1 轮就动了手」判成「一次都没调」。**

`runTurns` 只合并了 trace 与 skills，`invocations` / `behavior.toolCalls` 留在各轮里没交出去。
断言于是退回扫合并后的 trace —— 远程 trace 是合成的（无 spans、无事件），扫出来恒空，
而「空」被印成「一次都没调」。多轮用例最想抓的恰是时机（第 1 轮只该问、第 2 轮才该退），
在假读数下彻底失效。

- 明细跨轮拼接并按下标重排（`at` 只保序，不冒充时间戳）；次数跨轮求和
- **任一轮没报就整段算没报**：只交半份会让「缺的那轮调没调」永远无从得知，而断言会拿
  这份残缺序列当真值

## [0.6.7] - 2026-11-30

### 修复

**`rsi --remote` 在跨机部署下是个假闭环：候选从来没上线，验证测的是旧提示词。**

此前 stage 只做两件事：把正文写到 `remote.prompts` 指向的**本地**文件，再 `POST /admin/reload`。
harness 与服务同机（共享文件系统）时，这等价于改了远端 —— 而那正是它被开发时的环境。跨机就
完全不同：服务重读的是它自己那份没被改过的文件，重载照样返回 200，候选从未生效。后果不是
报错，而是**假采纳**：通过率的变化全是噪声，账本上却写着「已验证、已采纳」。

改成两件让这件事不可能沉默的动作：

- **正文从 HTTP 过去**（`PUT /admin/prompts/:agent`，需要 agentia-service ≥ 0.2.3）。写的是
  服务注册表报的 `source` 绝对路径，不再假设共享卷。老服务返回 404 时直接报错并写明版本
  要求，而不是「写了本地那份就当成功」。
- **每次 stage / 还原 / push 之后核对 digest**：拿 `GET /admin/prompts` 报的版本与期望值比，
  不一致就判 `rsi.no_signal`。判据从「重载返回 ok」换成「服务现在跑的正文就是我以为的那份」。

顺带把崩溃回收与写入失败的回滚也接到同一条通道上；`PUT` 本身失败（远端从未改变）时不再
留 pending 记录 —— 那条记录的语义是「远端可能停在候选上」，此时并不成立。

## [0.6.6] - 2026-11-30

### 新增

**`expect_stop`：断言「这一轮是怎么结束的」。** 取值是受控词表（`end_turn` / `suspended` /
`accepted` / `cancelled` / `error` / `max_tokens` …），命中任一即通过。

此前判定只有布尔 `ok`，而它只认 `completed` —— 于是「审批挂起」和「网关 500」在报告里
长成同一个 `ok: false`。前者是 agent 做对了（HITL 就该挂起），后者是环境挂了，而它们要的
处置完全相反。后果不是判错一两条，是**没人写这类用例**：审批类 agent 一测就红，整片
非终态行为（挂起、异步受理、取消）成了评测盲区。

写了 `expect_stop` 就以它为准，`ok` 不再参与判定；两个同时写在加载期直接拒绝（两种解释
都能写出「我以为是 A、跑出来是 B」的用例）。老用例一个字都不用改。

### 修复

**`rsi --remote` 的管理调用从来没带过路径。** `callRemote` 把 base url 直接交给 `fetch`，
`path` 只写进了报错文案 —— 于是预检的 `GET /admin/prompts` 打在服务根路径上，远程 RSI 一开跑
就 404。一直没被发现是因为测试桩只读 `init`、不看 URL（断言全绿），而 `eval --remote` 走的是
另一条 A2A 链路（评测一直正常）：两份证据互相矛盾，看起来像配置问题。现在 `joinUrl` 在调用前
拼好，并加了一条只断言「请求发到哪个地址」的测试（含 base 带尾斜杠）。

**远程模式下工具断言一律判「（无调用）」。** 远程那份 `trace` 是合成的 —— 只有 traceId 与
usage，没有 spans、没有事件，在它上面扫 `tool.input` 恒定得到 0 条。于是 `expect_tools` /
`expect_tool_counts` / `expect_tool_args` 在远程模式全部失效，判出来的「一次都没调」其实是
「这一侧看不到」。而「答案对但过程脏」（该拒绝却发了退款单、该查两次查三次）正是只能靠
这三条抓住的东西。

现在服务端直接把明细（名字 + 入参）交过来，harness 用它、不再反推；服务没交时判
**「验不了」**（提示服务端版本）而不是「没调」—— 前者让人去升级服务，后者让人去查 agent。

**`stopReason` 收成受控词表。** 此前是裸 `string`，各 runner 报什么都行，任何基于它的断言
跨 runner 都不可移植。现在复用引擎的 `AgentStopReason`，再加 harness 自己的五个
（`threw` / `timeout` / `accepted` / `cancelled` / `unknown`，全部发生在引擎还没开口的时候）。
`tests/types/stop-reason.types.ts` 钉住「引擎加成员而这边没跟上 ⇒ 编译失败」。

**`expect_tool_counts` 允许 0。** 此前要求正整数，于是「一次都不该调」根本写不出来 ——
越权退款、不该发的邮件、不该读的表全靠这一档拦住。0 与「不写这个键」是两个意思：
前者是明确的期望，后者是不管。

### 更动

`evals/types.ts` 拆成 `types.ts`（用例与结果的形状）/ `eval-expect.ts`（判定标准）/
`stop-reason.ts`（收尾词表）三份 —— 行长守卫逼的，但边界本身也说得通：改一条断言不该
让人翻整份评测模型。

## [0.6.5] - 2026-11-30

### 新增

**终端报告的每条用例行多了工具调用次数。** `PASS  refund-shipped  (1650 token, 2 轮, 3 工具)`。
看板 0.6.4 已经有了这一列，但命令行里跑完一轮评测，人第一眼看的是这几行 —— 「通过」与
「它真的动手了」在那里必须能被分开读。没读数时整段不印（不是 `0 工具`）：把「这一侧
算不出来」印成「一次都没调」，正是 0.6.3 修掉的那个错误；有读数时 0 照印，那是结论。

### 修复

**报告详情页的详情行比表格窄一格。** 用例表加「工具」列时表头改成了 7 列，详情行的
`colSpan` 还写死在 6 —— 展开后那一段与表格右边缘差一格。现在 colSpan 取自表头数组的长度，
并加了一条测试盯着两者相等（下一个加列的人不会再踩）。

## [0.6.4] - 2026-11-30

### 新增

**报告详情页的用例表多一列「工具」** —— 工具调用次数。这个读数此前只在展开后才看得到，
而它回答的恰是「到底有没有动手」：一条话术满分但一次工具都没调的用例，与一条真的查了账的
用例，在只看「通过 / 未通过」时长得完全一样。破折号是「没这个读数」（老报告 / 老服务），
与 0（跑了没调）刻意不同。

## [0.6.3] - 2026-11-30

### 修复

**远程评测里「工具调用」恒为 0。** 远程 runner 拼出来的 `trace` 是合成的（只有 traceId 与
totalUsage，没有 spans、没有事件），而用例结果仍然对它跑 `runSummary` —— 在上面数
`tool.output` 事件必然得 0。于是「这一侧算不出来」被印成「一次都没调」，报告看起来完全正常。

同一份读数在两个库里有两种口径，混用是根因：`metadata.toolCalls`（数组）数的是 capability
span，只覆盖技能 / 子 agent / MCP 工具；引擎的 `SpanKind` 只有 `run | capability | llm.turn`，
**普通工具不建 span**。业务 agent 里查单、算账、发消息这类普通工具才是绝大多数。

现在服务报 `metadata.toolCallCount`（含普通工具的次数），harness 给远程 runner 一个
`behavior` 位、以它为准、不再从合成 trace 反推。三态：报了 0 就是 0，没报就**字段缺席**
（报告里不显示），不是 0。

**`--repeat > 1` 时行为三读数整体消失。** `aggregateSamples` 只搬了 `iterations`，
`peakContextTokens` / `compactions` / `toolCalls` 一句都没提 —— 于是「多采样几次做稳定性判断」
这个用法恰好让归因的输入维度少一半，而报告不会报错，只是那几个字段不见了。口径按语义：
次数与压缩次数求和、峰值取最大；任一份没读数就整体缺席（当 0 相加会得到「变少了」）。

## [0.6.2] - 2026-11-30

### 修复

**报告详情页打不开（0.6.0 起）。** 逐条用例里新加的那段「判官：不合格项」读了 `raw`，
而 `var raw = rawByName[c.name] || {}` 写在它下面 —— `var` 会提到块首，读到的是
`undefined`，于是整页渲染炸在 `reading 'judge'`。0.6.0 / 0.6.1 所有报告的详情页都是坏的，
只是没人点开过：列表页与总览用的是库里那份摘要，不经过这段代码。

修法是把这个对象**先取再用**。另加 `tests/board-cases-view.test.ts`：用最小 DOM 桩把
`casesPanel` 真跑一遍 —— 这段代码是拼进内联脚本的字符串，typecheck 与单测原本都看不见它，
只在浏览器里炸。

## [0.6.1] - 2026-11-30

### 修复

**`harness rsi --judge` 与 `--remote-world` 仍然没通电。** 0.6.0 把两者接进了 `eval`
那条路，但 RSI 侧还差两处：旗标白名单里没有这两个名字（`rsi --judge` 直接报「不认识」），
而 `runRounds` 把调优一项项手抄着往下传 —— 判官不在那份清单里，于是即使解析成功也到不了
`runSuite`。症状是「明明开了判官，它却说没开」，而人只会以为自己旗标写错了。

现在 `runRounds` 也改用 `pickTuning`：调优（超时/并发/重试/采样/判官）只在一处展开，
漏传一项就等于基线与候选跑在两个世界里。这是 `pickTuning` 存在的原意，此前 RSI 有三处
各自手抄，正是它要防的那种漏。

## [0.6.0] - 2026-11-30

### 变更

**评测能验证「业务状态真的变了」，不再只验证「模型这么说了」。** 此前断言只有两类证据：
最终文本与调用序列。业务 agent 的失败绝大多数在这两者之外 —— 工具可以带着正确的
orderId 返回 error，模型也可以什么都没调就回一句「已处理」，而这两种错在只看文本时
都是满分。四件东西补上这一层：

- **工具桩**（`tools/*.json`）：声明式业务工具替身，入参 schema + 返回值模板 + 副作用。
  给 agent 真实可调的工具，不必接后端。桩驱动一份**每条用例一份**的内存世界，
  `--repeat` 的每次采样都重置（否则第 2 次是在第 1 次留下的残局上跑的，那个差异会被
  读成模型抖动）。
- **`seed` / `expect_effects`**：前置状态与终态断言（`orders.42.status=refunded`）。
  这是唯一**不看被测对象自己说了什么**的判据。通过时也把读数写进报告 —— 一条从来没被
  看过的断言，就是一条谁也不敢信的断言。
- **`tags` 业务域分片**：报告按域出通过率，看板上是详情页的一张表。刻意不参与判定
  （一个域常常只有 3~5 条用例，掉 1 条就是 -20pt，分片级判据会疯狂假阳性），只进门的
  理由（`受影响业务域：logistics(1)`）与看板。
- **`variants`**：一条模板 × N 行 CSV = N 条独立用例。业务场景天然是「同一个任务、
  二十组数据」，复制二十个 Markdown 的代价不是麻烦，而是改一处判定标准要改二十遍 ——
  漏一处就是一个永远通过的死用例。

另加 `expect_max_duration_ms`：SLA 是硬指标，此前耗时只被记录、从不被判。

**四类此前结构性测不了的业务场景补上了：记忆、时序、远程副作用、开放式质量。**
上面那一层解决的是「终态对不对」，这四件解决的是「那个终态是不是在正确的上下文里
达成的」：

- **`memory_seed`（预置记忆内容）**。`memory_keys` 只能水合一个**空** store —— 它声明的
  是「跑完读哪几个键」，不是「起手已经知道什么」。于是「这个客户第二次来投诉，语气该不
  该变」这类场景只能从零开始，agent 给出任何答案都合理，而报告会给一个错误的绿。现在
  `memory_seed: memory.json` 把一份 JSON 在跑之前灌进记忆（agent 自己的写入仍然生效，
  不是只读包装）。种子是 JSON 而不是 `path=value`：记忆天然结构化（用户画像、工单摘要），
  而 `seed` 那个标量解析只认四个字面量。**不写 `memory_keys` 时水合的键就是种子的顶层
  键** —— 「种了一条记忆却忘了声明水合」等于没写，加载期不再允许这种半成品。
- **虚拟时钟与慢工具（`advance` / `latency_ms`）**。退款 T+1 到账、优惠券过期、重试退避，
  判据里都含「过了一段时间之后」，而静态终态看不出来。世界现在带 `clock.now`（缺省固定
  `2026-01-01T00:00:00.000Z`，不跟真实时间走 —— 否则同一条用例两次跑的是两个世界），
  桩可以用 `{ "advance": "3d" }` 推进它，`expect_effects: [clock.now=…]` 照常断言。
  **`advance` 是独立的副作用类型而不是 `set clock.now=…`**：算「三天后」要读当前时刻再
  格式化，而副作用模板只做字符串插值。`latency_ms`（上限 5 秒）让工具真的慢下来，否则
  `expect_max_duration_ms` 永远只有「快」和「更慢一点」两种读数，超时路径（会不会重试、
  会不会胡编「处理中」）从来没被测到过。
- **远程模式的世界快照**。`--remote` 时世界在对方手里，此前带 `expect_effects` 的用例
  在远程模式下是结构性为空 —— 只剩口头验收。契约是 A2A metadata 的 `world` 字段，
  `--remote-world` 显式声明对方会报，预检据此放行或拒绝；**声明了而某轮没报，那一条判
  失败**（「验不了」不是「验过、通过了」）。多轮只取最后一轮、不继承上一轮 —— 读一个
  过期的世界然后通过，是最坏的一种绿。
- **判官与校准**。语气、准确性这类没有规则式判据的东西，此前完全在评测之外，于是 RSI
  会把它读成「没有变化」。判官是**唯一**会引入模型不确定性的判据，所以四条硬约束抵消它：
  清单式（只答 yes/no，聚合是算术）、**默认不进 `passed`**（只留读数）、参与判定必须先过
  校准（样本 ≥ 8 且与人工标签一致率 ≥ 0.85，不满足则跑之前就拒绝 —— 7/8 与 8/8 在统计上
  分不开，一致率再低一点的判官拦下的东西将近一半是它自己看错）、只做否决不做排名。
  判官自己坏掉（格式不合、拒答、网络）时门控用例**判失败**而不是跳过：格式错误的判官
  等于这条免检，而那正是最该被拦下的一类静默放过。`--judge` 打开，只写不带值时用被测
  对象同一个模型（会有自偏好，报告里会记下这笔代价）。

**走势图改用 ECharts（自托管子集），不再手写 SVG。** 手写那条路每加一张图都要重做
一遍坐标换算、刻度选取、悬停命中、末端标签，还得记着「文字不能进 svg」——
`preserveAspectRatio=none` 让折线随卡片伸缩，同一个变换也把字形横向拉宽，看上去像
"数字模糊"，实际是扁的（上一版为此把轴标签改成绝对定位的 div 叠在 svg 上）。
换掉之后这些都不必再各自维护，同时补上三处此前的缺失：悬停提示不再是浏览器那个
灰底原生 `<title>`（现在是带时间与百分比的浮层，配色跟着主题走）、线尾直接标出当前
值、上边留白让 100% 的线不贴边。

体积与约束：按需打包（line + grid + tooltip，末端数值用 series 自带的 `endLabel`，
不需要 markPoint）**470.9 KB / gzip 158.7 KB**，完整包是 1010 KB。产物入库
（`src/server/assets/echarts.min.js`），部署侧仍是 `npm ci --omit=dev` 后直接跑 `dist`，
不需要 esbuild；`npm run assets` 只在改了登记的部件时才要重跑。

它走 `GET /assets/echarts.js` 独立请求（ETag + gzip，命中 304 一个字节都不传），
**不进页面壳**：页面仍是 83 KB，而 ECharts 源码里的字符会当场截断那个模板字面量。
依旧零外链 —— 不碰 CDN，断网可用。四处集成边界一次写对：init 必须在节点进文档之后
（否则量到 0 宽、画出空白）、每次视图重建要 dispose（20 秒自动刷新否则稳定泄漏 canvas）、
主题切换要重画（canvas 不认 CSS 变量，颜色在 init 时固化进 option）、宽度变化要 resize。

### 修复

**`--remote-world` 与 `--judge` 两侧各接了一半。** 前者只接进了 RSI 的远程通道
（`remote-stage`），却只挂在了 `eval` 的旗标白名单上：`harness eval --remote --remote-world`
解析得到、跑起来却被忽略（远程副作用断言依旧不放行），而 `harness rsi --remote-world`
直接报「rsi 没有这个旗标」。后者更彻底 —— 判官只进了 `eval`，RSI 的基线、候选、留出集、
regress 四段全都没传：工程里一旦写了 `judge_gate: true`，`harness rsi` 会在开跑前抛
「需要 --judge」，而人手上明明给了。

现在判官挂在**调优**上（与超时/重试同一个位置，`pickTuning` 统一往下传），
`harness rsi --judge` 一次生效于全部四段 —— 这不是顺手：任一段少一个判官，两边的通过率
差的就不只是 agent，还有判官的口味，而报告上看起来完全正常。顺带把 RSI 侧那些各自
手抄的调优 spreads 收回 `pickTuning`（漏传一处的隐患正是它当初存在的理由）。

**开并发评测时，两条用例会互相清掉对方的世界。** 工具桩的世界挂在 Runner 上（桩的闭包
在装配期就绑定了它），而 `runSuite` 是全用例共享一个 Runner —— `--concurrency > 1` 时
两条并发的用例各自 `reset` 的是**同一份**世界，第 2 条刚种下的前置状态会被第 1 条冲掉。
现在本地评测每条用例各建一个 Runner（装配是纯内存操作，代价接近零）。这个缺陷在加桩
之前不存在，加桩之后如果不改，症状是「开了并发之后通过率莫名其妙掉一截」，而 trace 里
看不出任何异常 —— 最难查的那一类。

**表格的数字列与表头终于对齐了。** `table()` 把单元格的 `cls` 落在了内层 `<span>` 上，
而 `num`（右对齐）与 `spread`（吃掉剩余宽度）都是**表格单元**的属性 —— 写在行内元素
上两者都不生效。于是表头按 `num` 右对齐、内容却按 `td` 默认左对齐，同一列的数字
看着左右不成线；`spread` 也一直没起作用。现在 `cls` 写到 `td` 上，数字列右缘与表头
对齐，剩余宽度交给指定的文字列。

修好 `spread` 后暴露第二个问题：吃掉余量的那一列会把其余列压到 min-content，长 id
（`2026-11-29T05-14-14-464Z`）断成四行、`11-29 13:04` 断成两行、`未知` 按字断成
两个。现在标识列（`.nw`）与所有数字列（`td.num`）禁折行。

**报告详情的「逐条用例」重排：展开的正文挂回用例名下。** 原先详情直接铺在表格行里，
和数据行同色同基线；里面的正文比同级的事实行还靠右 9px，一段文字出现两条左对齐线，
最下面那行 `trace` 看起来像掉在表格外面。现在详情收进一个带竖线的容器（所有内容
共用一条左边界），`trace` 改成带底色的可点击小标签，行首加一个 CSS 画的三角指示
「这行能点开」，每条用例结束处留分隔线。工具条（只看失败 + 说明）原来那句多余的
`margin` 与 toolbar 的 padding 叠加，按钮位置偏下，一并去掉。

顺带修掉 `el()` 的第三参数只认字符串的问题：`el('td', '', pill(...))` 会把节点
`String()` 成 `[object HTMLSpanElement]`，而这行代码看上去完全正确。现在传节点就挂节点。

**走势图的坐标轴文字不再被横向拉宽。** 折线用 `preserveAspectRatio="none"` 随卡片
宽度伸缩，但同一个变换也作用在 `<text>` 上：640 的 viewBox 铺到 1500px 的卡片时，
9px 的字被横向拉伸 2.3 倍，字形变扁、笔画发虚 —— 看上去像「数字模糊」，实际是
几何变形。现在轴标签与首尾时间改用绝对定位的 div 叠在 svg 上（纵向本就不缩放，
百分比定位与线精确对齐），字号回到 10.5px、颜色从 `--dim` 提到 `--muted`。

**看板 HTML 不再可缓存，页面上多一枚启动时刻标记。** 整页 CSS/JS 都内联在这一个响应里，
而响应头原先既没有 `cache-control` 也没有 `ETag` / `Last-Modified` —— 浏览器可以自行决定
复用，重部署并重启容器之后仍会有人看到上一版界面，且**无法从界面上判断到底哪边是旧的**。
现在响应带 `cache-control: no-store`，同时侧栏底部显示本进程启动时刻（如 `启动 11:49Z`，
UTC）：看不到这一枚就说明拿到的是旧页面，而不是部署没生效。

**看板不再把两个「通过率」并排写成一句话。** 报告里有两个都叫通过的数，分母不同：
`passed / total` 是**用例级**（一条用例过半样本通过才算过），`passRate` 是**采样级**
微平均（分子分母都是样本次数）。`samples = 1` 时两者逐位相同，一旦按 `--repeat` 采样
就会变成「13 / 16 条通过 · 75.0%」这种看着像算错的组合（真值是 24 / 32 次）。
现在概览卡与报告详情分别标出口径，明细页直接给精确的样本级分子分母；报告列表在有采样
时于表头补一句「按次数计率」。

顺带修掉两处排版硬伤：数字表的列宽由 auto 布局均摊，短列之间裂出几十像素的洞 ——
改成让指定的文字列（`agent / 模型`、`目标`）吃掉余量，号码列贴紧；轮次表的 `采纳 = 0`
不再是满亮白字，改为灰度，绿色的只留「这一轮真的采纳了」。

**看板的凭据输入框接受连 `Bearer` 一起粘贴。** 占位提示原先写的是
`authorization: Bearer …`，照着填就会得到 `Authorization: Bearer Bearer xxx` ——
也就是**唯一一种必然 401 的填法**。提示改成「只填 key，不含 Bearer」，同时在提交时
剥掉前缀：两种粘法都收。

### 变更

**看板换成读数式版式，去掉仪表盘模板的视觉。** 六宫格指标卡改成一排竖线分隔的读数轨；
面积图改成无填充折线，只留 0/50/100 参考线与首尾时间标注；彩色药丸改成方角等宽标记；
圆角从 10px 收到 3px，且只用在可点的控件上；导航去掉了无实义的字形图标（`◧ ▤ ⇄`）。

顺带修掉一个排版硬伤：`.card .k` / `.tbl th` / `.block b` 上叠了
`text-transform:uppercase` 与 `letter-spacing`。这两条是为英文标签写的，套到中文上
上半句无效、下半句把「最新通过率」拉散成「最 新 通 过 率」。现在标签只靠字号与灰度区分。

## [0.5.1] - 2026-11-29

### 新增

**读数进库：Postgres 成为常驻部署的数据面（`src/store/`、`harness db`）。** 此前看板只读
`.workspace` 里的 JSON —— 单机开发够用，但"要长期跑的服务"需要的是能按维度查、能分页、
能归档、能事务写入的东西。分界按**谁写谁读**切：资产（`agents/` `skills/` `evals/`）仍留
Markdown 文件（它们是 `git diff`、PR 评审、`rsi revert` 的对象，进库就没这些了），读数
（报告 / 轮次 / 账本 / 预算窗口）进库。两条路都不排他：不设 `DATABASE_URL` 就是原来的文件
后端，`serve` 照旧能起；设了就 `PgStore`，页面看到的是**同一套** `ReadStore` 形状 —— 后端
差异全收在那一层，页面里没有 `if (backend === 'db')`。写入只发生在 `eval --save` / RSI 的
落盘路径与 `harness db sync`（幂等回填，内容指纹做幂等键），看板自己不写库。
`harness db status|migrate|sync|prune`：`status` 只读不迁移（出故障时最不该跑的就是会顺手
改 schema 的命令），`prune` 必须 `--before` 且不带 `--yes` 只预览（这是唯一会丢审计证据的
动作）。`pg` 是**可选 peer**：不用库的部署不该被迫背一个驱动。

**看板重做成完整产品，而不只是一块"能看的页面"。** 侧边栏 + hash 路由 + 六个页面（概览 /
评测 / 报告详情 / RSI 轮次 / 决策账本 / 对比 / 系统）+ 逐用例下钻 + 两份报告逐条对比 +
通过率趋势 + 命令面板 + 自动刷新。新增 `/api/overview`（一次取齐，避免三个接口三次采样给出
互相矛盾的快照）、`/api/trend`、`/api/compare`（服务端算差异）；`/api/reports` 与
`/api/rsi/journal` 支持筛选与分页。概览的"路由准确率"与"成本"各自显示"未知"而不是 0 ——
`0` 与"不知道"是两件事，混了就会把"没定价"读成"没花钱"。

**容器部署（`Dockerfile` / `docker-compose.yml` / `docker/entrypoint.sh`）。** 两个容器：
看板 + Postgres。启动顺序是契约：等库（用幂等的 `db migrate` 当探针）→ 迁移 → 回填 →
`serve`，任一步失败就退出交给编排重启。不做"连不上库就退回文件"的降级 —— 那会端出一块
看起来正常、其实空着的看板，而编排对"启动失败"有成熟处理，对"起来了但数据不对"没有。
镜像非 root、不带密钥、不带工作区数据；`HEALTHCHECK` 只问"进程在不在"，不顺带查库
（PG 抖一下就把一个还能跑的容器重启掉，会让依赖故障变成全量不可用）。NAS 这类"构建机就是
宿主机、源码只能以压缩包上岛"的环境用 `node scripts/docker-bundle.mjs` 出一个
`Dockerfile + app.tar.gz` 的上岛包（`docker/Dockerfile.bundle`，与根 `Dockerfile` 只差
源码怎么进镜像）。

### 修复

- **文件后端的通过率默认给 0，与库后端给出两个结论。** 报告里没写 `passRate` 时（手写的、
  早期的）文件后端回 0%，而库后端按 `passed/total` 算 —— 同一份数据，趋势图上一个说 0%、
  一个说 50%。现在两边都按分数算。
- **`/api/compare` 的缺省方向是反的。** 缺省取"最近两份"时把**新的**当成了基准、旧的当
  候选，于是看板上常常显示"退步了"，而事实是对比方向反了。现在 A 是更早的那份（基准）、
  B 是更新的那份（候选），只给一边时另一边按"最近且不同"补齐。
- `tests/watch.test.ts` 的 `--until` 用例给 40ms 余量，机器一忙就会"第一轮还没开就到期"
  （偶发 `0 !== 1`）。余量提到 300ms、sleep 400ms，语义不变。
- **`rsi status` / `rsi ledger` 碰到字段不全的旧记录会整条崩。** 类型上 `gate.fixedCases`、
  `holdout.gate`、`manifest.hypothesis` 都是必填，盘上不保证 —— 早期轮次只写了 `gate.reason`，
  手写的账本更随意。读侧改成宽容：缺项按"没有这项证据"算，并把这一条明确标出来，而不是
  为一行老数据让整个命令失败（`ledger` 的职责是"把决策史一次摆出来"）。
- **回填把 `._*.json`（macOS AppleDouble）当成坏账本，容器因此无限重启。** 打进 tar 的
  Mac 元数据在容器里是 `._2026-...json`，`readCycles` 只看 `.json` 后缀，读到空壳就抛，
  容器重启、再抛。现在 `.` 开头一律跳过 —— 这是 `assets/discover.ts` 早就有的约定，
  `rsi/cycles.ts` 与 `server/read/reports.ts` 是漏网的两处。

## [0.5.0] - 2026-11-29

### 新增

**三阶段加载的第三层：技能正文里的参考段按需加载（frontmatter `references: on-demand`）。**
前两层本来就存在 —— 描述常驻工具表，正文在调用时才进子循环 system。缺的是第三层：一份
300 行的技能里往往只有 30 行是「怎么做」，其余是字段表、示例、规范原文，它们此前**整份**
进 system，每次调用都付一遍上下文。开启后每个 `## 参考：<名字>` 段落不再进 system，只留
一行索引，子循环多一个 `load_reference({ name })` 工具按需取原文。缺省关闭 ⇒ 既有资产
逐字节不变；资产自己已有同名工具时在**装配期**报错，不让模型在两个同名工具里随机选。
按二级标题切而不是拆附件：资产是 RSI 的改动单位（一份 md = 一个 before/after），参考段留在
同一文件里，改它、回滚它、算 fingerprint 都走同一条路。

**`harness rsi --ablate`：消融对照 —— 「整份退役会不会更好？」** 与简化的分工是两种问题：
简化问「能不能变短」（默认这份资产有用），消融问「把它从工具表里拿掉，用例照样过、还是
反而更好」。按简化的逻辑这类资产永远删不掉 —— 它们只是「可以更短」，不是「没用」。
提案是机械的（基线里**被调用过**的技能各一条，按调用次数降序，不走模型走一遍只会多花一次
调用），采纳判据也是机械的：门放行（无回归）之后，成本（不可比时退回 token）至少降
`--ablate-min-gain`（缺省 10%）；两边都没有读数就不采纳 —— 省了多少都不知道，不能说
「更便宜」。退役 ≠ 删文件：frontmatter 写 `retired: true`，正文原样保留，回滚只是删一行，
`git diff` 里也一眼看得见退役了什么。`--max-ablate`（缺省 1）限本轮验证条数，不占
`--max-verify` 的额度。

### 修复

**远程评测链路的四处静默失效（2026-11-29）。** 四处都不报错，只在报告里失真 —— 而失真的
报告比红的报告贵：它会让人把「测的不是同一个东西」当成「提示词没效果」。

- **幂等**：每次 `message/send` 带稳定 `messageId`（`contextId:turn:正文指纹`），整段重试复用
  同一个。此前重试即可能开出第二个任务，token 与成本凭空翻倍。
- **重试**：429/502/503/504 退避重试 3 次（200/600/1500ms ± 抖动），4xx 与 500 不重试；
  `blocking` 回 `working`/`submitted`（意图入口还有 `dispatch.status=accepted`）不再判失败，
  拿 taskId 走 `tasks/get` 等到终态。
- **预检三方对账**：`preflight` 从「映射文件 = 服务」扩到「harness 资产 = 映射文件 = 服务」，
  统一用正文 sha256 前 12 位；不一致拒绝开跑，`--sync-remote` 推完再复核一次。
- **读数缺失不记 0**：意图入口只报 router 自己的 usage、且不报 toolCalls；有 taskId 时用
  `tasks/get` 补查，补不到标 `costKnown:false`（`costNote:'unreported'`），不拿 router 的
  派单成本顶替用例成本。

### 变更

- `timeoutMs` 从「单请求超时」改为「整段预算」（含退避与轮询），缺省仍 5 分钟；接口名与
  CLI 参数不变。老配置无需迁移，但长任务现在不会因为多次退避而把总时长放大数倍。

## [0.4.1] - 2026-11-28

### 新增

**RSI 从「改措辞」跨到「改策略」：四维归因 + frontmatter 白名单 + 声明式策略字段。**
此前 RSI 只能重写 Markdown 正文，改不了真正决定运行时行为的旋钮；而失败归因只有
`stopReason` 与断言文本，「上下文撑爆」「绕圈」「工具选错」「结果不对」长得一样。这次
三段一起补上，让「改策略」成为一轮能被装配、能被评测、能被门验证的进化，而不是改了
磁盘却没人读的空壳。

- **L1 四维归因**：`evals/types.ts` 的 `CaseResult` 带上峰值上下文 / 压缩次数 / 工具调用数，
  由 agentia 0.10.17 的 `runSummary(trace)` 派生（`usage.missing` 的 turn 不算峰值）。
  归因据此把结果类失败中的「反复压缩或峰值远超输出」升级成 `context_overflow`，
  失败签名带行为档位（`[ctx≥100 tools1]`），同类断言失败按运行行为细分。提示词的失败
  证据同步显示四维读数；
- **L2 frontmatter 白名单**：提案可带一个只含白名单字段的 `---` 头改策略，入选标准是
  「harness 解析 → buildApp 装配 → agentia 真执行」。agent 可改 `maxIterations` /
  `maxCostUsd` / `contextBudgetTokens` / `retryMaxAttempts`，skill 除 `maxCostUsd`。
  非白名单字段一旦出现**整份提案拒**（不是忽略、不是只采纳一半）。`AssetPatch` /
  `AcceptIntent` / `JournalEntry` 都记 `settings` 与 `settingsBefore`，采纳落盘、回滚
  恢复 frontmatter；`renderFile` 按 settings 覆盖/追加、按 removeKeys 删除字段行，
  保留排版与注释；
- **L3 声明式策略字段**：`src/run/policy-fields.ts`（在 `run/` 层，不反依赖 `rsi/`）把
  `contextBudgetTokens → createBudgetPolicy({ budgetTokens })`、
  `retryMaxAttempts → retry: { maxAttempts }`，`buildApp` 装配进 `AgentApp`。坏值在
  `createRunner()` 阶段就抛错（不是静默忽略）；文档点名但 agentia 运行时没有的字段
  （`compactWhen` / `retryOn` / `stopWhen` / `maxDelegate`）不实现空壳；
- **提示词**：策略字段节给出各字段当前值与用途（各自取自己的来源，不把 maxCostUsd
  当成上下文预算）；运行时类失败（上下文撑爆 / 绕圈 / 成本失控）优先拧旋钮，结果类
  失败仍优先改正文。真机验证：给 `context_overflow` + 峰值 128k + 压缩 5 次的证据，
  提案器自发输出 `{"maxIterations":"6","contextBudgetTokens":"48000"}`。

依赖下限抬到 `^0.10.17`（`runSummary` 在该版进公共导出面，须先于本包发布）。

**`--repeat n`：把「单次观测」变成「测量」。**

回归门一直有否决权，而它读的 `passRate` 此前是**一次观测**：温度不是 0，同一条用例同一份
资产两次跑分本来就可能一个过一个挂。88% → 92% 可能只是两次抽样之差，`pass_rate_dropped`
会据此否决一个本身没问题的提案；反向的假进步还会进账本，成为下一轮的先验 —— 错误就此复利。

- `src/evals/sample.ts`（新）：同一条用例重复采样 N 次并聚合。**N=1 时原样返回**，
  一个字段都不加 —— 默认路径与没有这个特性时逐字节相同；
- `CaseResult` 增 `samples` / `passedSamples`；`EvalReport` 增 `samples` 与
  `passRateLow` / `passRateHigh`（Wilson 95%，小样本与极端比例下都不越界）；
- `passRate` 改为**样本级微平均**（`Σ passed / Σ samples`）。`samples=1` 时与旧的
  用例级比值逐位相同，老报告的读法不变；
- `src/evals/significance.ts`（新）：两比例单侧 z 检验。`gate` 只在「两边采样数相同且
  ≥ 2、用例集相同、z < -1.645」时按退步否决；否则退回点估计，行为与之前完全一致；
- 新增门结论 `pass_rate_dropped_not_significant`（`ok: true`）：看见了下降但采样量
  不足以支持结论。**单独一个 code**，因为它下一步该做的是加大 `--repeat`，不是改提示词；
- `--repeat` 走 `tuningOf` 单点接线，`eval` / `rsi` / `rsi --watch` / `rsi regress` /
  留出集自动同值 —— 基线跑 1 次、候选跑 3 次会让门拿两种噪声水平的读数互比。

**`harness history`：用例级时间维度，抖动用例不再有否决权。**

报告是孤立文件：它能回答「这次比上次好不好」，回答不了「这条用例本来就是抖的还是这次
真坏了」。没有后者，门的每一次否决都可能是在给一次坏运气发奖。

- 每次 `harness eval` 往 `.workspace/evals/history.jsonl` 追加一行（`--no-history` 关掉）。
  与 `--save` 无关：报告是某一次的快照，历史是所有次的走向；
- `src/evals/history.ts`（新）：读侧坏行**计数跳过**、不抛错（它是旁证，不该挡住主流程），
  但把 `skipped` 交回调用方，由 `harness history` 出声；
- 抖动判据是**同条件矛盾**：同一 `(资产指纹, 用例集指纹)` 下既有全过又有全挂，或同一次
  运行内 `0 < passedSamples < samples`。不是「历史通过率 < 100%」—— 那会把「修好过一次、
  之后一直稳」的用例也算成不可信，而它恰恰是可靠的；
- `error` / `threw` / `timeout` 这三类**运行失败**不参与判定（`recent` 里画成 `E`）。
  这条是照真机误判加的：用错 key 跑了一轮 nightly，三条用例全 `stopReason=error`，
  于是账本里成了「同样条件下既过又挂」，三条用例一起失去否决权；
- `gate` 增 `GateOptions.flaky`：变失败的用例**全部**是抖动的才降级为
  `case_regression_flaky`（`ok: true`，理由带依据）；混着一条稳的就照旧否决，并把被排除的
  几条列进理由（读的人要能复核）。名单由 `verify` / `holdout` 自己读，不做四跳透传 ——
  漏传一处的症状是「有时认抖动有时不认」，那是最难查的不一致；
- `harness history [--tail n] [--check] [--json]`：表格 + 抖动依据，`--check` 有抖动即退出码 1。

**nightly：真模型冒烟，三条最便宜的用例。**

离线 e2e 验证的是协议实现，用假端点 ⇒「DeepSeek 改了 `usage` 字段」「价格表过期」
「模型行为漂移」一件也测不到。`scripts/nightly.mjs` 用真 key 跑
`examples/pipeline` 的三条 train 用例，断言：跑到 3 条、全过、成本读数可用、成本
`< $0.05`、token 正常、**隐含单价在 `$0.1–$2.5 / 1M`**（价格表过期的探测器）。
`.github/workflows/nightly.yml` 每天 UTC 18:00 跑；secret 缺失时打 `::warning::` 并退出 0。

### 变更

**第二个示例 `examples/pipeline`**：两个技能 + 多轮 + 留出集（`phase: 1`）。`starter` 只证明
「最小工程能跑通」，这个证明「换一种形态也能跑」—— `expect_skills`、多轮断言口径、留出集
批次号这些机制才开始被走到。真机 5/5 通过，约 `$0.009`。

**版本一致性检查进 `npm run check`**（`scripts/version.mjs`）。防两种事后才发现的错：
升了包版本没写 CHANGELOG（发布页是空的一节），或写了新版本节却没升包版本。顺带查版本号
重复与「最新应在最上」。`npm run bump patch|minor|major` 一键升版（把 `[Unreleased]` 落成
版本节）。没用 changesets：单包 + 手写 CHANGELOG 的场景下它只带来维护面。

**离线 e2e 增并发与账本两条**（31 条）：`--concurrency 2 --repeat 2` 的结果顺序必须与串行
逐条一致（顺序变了，diff 就不再只是资产差异）、并发粒度是用例而不是采样；以及
「每次 eval 自动记账」的 CLI 接线。

**内部拆分**（都在 400 行守卫之内）：`evals/model-note.ts`（报告的模型事实）、
`evals/verdict.ts`（「能指名到用例」那条判据，因为它会被历史改写）。

**测试带上覆盖率门禁**（`npm test` 内建）。

此前 93% 只是「这次碰巧」：CI 不跑覆盖率、不设阈值，新模块（`config-balance.ts`）
已经掉到 77% 行 / 58% 分支而无人知晓。现在 `npm test` 用
`--test-coverage-exclude='tests/**'` 只统计 `src/`，阈值 87 行 / 79 分支 / 88 函数
（当前水位 89.4 / 81.1 / 90.2）。

顺带修一处旧文案：`pass_rate_dropped` 的理由原先输出「下降 -33.3pt」（负号重复）。

## [0.4.0] - 2026-11-28

> **依赖前提**：本版起 `src/run/menu-read.ts` 从 `@migor/agentia` import 三个 run 根属性常量
> （`MENU_HASH_ATTR` / `MENU_NAMES_ATTR` / `PROMPTS_VERSIONS_ATTR`）。它们**在 agentia 0.10.16
> 才存在**，所以发布顺序是「先发 agentia 0.10.16 → 再把本仓下限写准 → 发本仓」。
> 锁在 0.10.15 的工程会在 `tsc` 上响亮报 `TS2305`（不是静默降级），`npm i` 一次即自愈。

### 新增

**报告能回答「这次的菜单与措辞，跟上次是同一个吗」。**

此前 `model-read.ts` 只回答了「换了模型没有」。两份跑分不可比的病因还有两个，而它们恰好
都写在 run 根属性上：**菜单变了**（多一个工具 / 某个 schema 收紧）与**措辞变了**（`@Prompt`
资产换版本）。缺这两个读数时，通过率掉 20pt 只能靠回忆归因，而回忆错的方向是把「换了资产」
读成「模型抖动」—— 归因错的结论比没有结论更贵。

- `src/run/menu-read.ts`（新）：`menuFacts(trace)` 只在 **run 根**读（子循环不设根属性，
  故无需另做过滤）；多个根说同一句话才取值，互相矛盾则缺席；
- `CaseResult` 增 `menuHash` / `promptVersions`（成功路径与「前几轮已跑完但崩了」的路径都带）；
- `EvalReport` 增 `menuHashes` / `promptVersions`（**集合**），三档语义不许压平：
  缺席 = 不知道（老报告 / 有用例没留下根属性）、`[]` = 确认没有、多个值 = 这批内部就不一致；
- `harness report` 的比较视图多两行读数（`菜单` / `版本`）与三条注意；
- `tests/menu-facts.test.ts` 12 条（读取 / 聚合 / 渲染出声 / 「只出声不否决」）。

**刻意不动 `gate()`**：加一条否决会改变「什么算变好」的对外解释权（那张表在 README 里），
而「换菜单 / 换资产版本」都是合法实验。RRSI 的正则化也不是否决，是**选择端**的过滤。

**留出集从「一轮验一次」变成「每批验一次」。**

留出集不变、轮次无限时，30 轮 × 每轮 5% 的累积假阳性约 78%：每一轮的门都在"合法地"
放过一点噪声，而每一轮都比上一轮更自信。修法不是多留几条用例（那只是把常数改大），
是让留出集**可消耗**。

- `evals/*.md` 增 `phase`（正整数，只对 `split: holdout` 有意义的批次号；写在 train 上
  或写错格式在加载期就报错 —— 两种都会静默失效）；
- `src/rsi/holdout-batch.ts`（新）：`holdoutProgress` / `pickHoldoutBatch` 选「序号最小且
  没用过」的那批，`appendHoldoutUse` / `readHoldoutUses` 记消耗账
  （`.workspace/rsi/holdout-uses.jsonl`）。**消耗与结果无关**：通过、否决都算用过；
  `--dry-run` 也算（验一眼就是看一眼）；验证本身崩了不算（那不是一次观测）；
- 全部批次用完后**拒绝**验证（不退回第一批发重用），理由里写清"补一批新用例或收工"；
  `rsi accept --from` 走同一条规则 —— 手写提案不是绕开消耗账的后门；
- 未声明 `phase` 的老工程**行为不变**（整份算一批、可复用），但复用次数落盘并在
  `rsi status` 出声 —— 加字段之前不偷偷改掉既有行为，是这个仓一贯的口径；
- `subsetReport`（`evals/split.ts` 新）：基线与候选必须比**同一批**，否则门会先报
  `case_set_changed`（"仅基线有 h2"）—— 那不是判定标准变了；
- `CycleReport` 增 `holdoutBatch`（批次 / 用例 / 用之前被用过几次 / 是否强制）。

**净简化配额：给「成本只涨不跌」的棘轮装刹车。**

回归门第 5 行刻意宽容（通过率提升时成本涨多少都放行），但宽容是单向的：每轮都能加一点，
没有一轮被迫删。改的是**调度**，不是判据：

- `src/rsi/shrink.ts`（新）：连续 `every`（缺省 5）条采纳的改动没让资产变小，或累计成本
  增幅超 `maxGrowth`（缺省 50%，相对增幅逐条相加）⇒ 这一轮是**简化轮**；
- 简化轮里：提案提示词明确"只许删与合并"并给出目标字数；变胖的提案在**跑评测之前**被挡下；
  「通过率没变但资产确实更小」算值得（判据是正文净减少 ≥ 5%）；
- 状态从 `cycles/*.json` 现算，不落游标：多一个"当前是不是简化轮"的文件，就多一处会与
  历史不一致的真相；
- `--shrink-every <n>` 可临时收窄触发间隔；`RoundStopReason` 增 `shrink_stalled`
  （这一轮被配额限定为只许删，而模型没交出可用的删除 —— 人去删一段）；
- `isWorthAccepting(outcome, { shrink })`：口子开得很窄，仍要过门（含留出集）。

**内部**：`evals/types.ts` 的聚合读数拆到 `evals/aggregate.ts`、轮次记录的读写并入
`rsi/cycles.ts`（单文件 400 行上限）；`CYCLE_SCHEMA` 2 → 3（只增字段，老记录照常可读）。

### 依赖

- `@migor/agentia` `^0.10.15` → `^0.10.16`。直接原因见上方「依赖前提」：`src/run/menu-read.ts`
  从上游 import 的三个 run 根属性常量在 0.10.16 才进公共导出面。caret 范围本来就允许
  0.10.16，**消费者侧装到的实际版本不变**，改动只是把下限写准。
- 0.10.16 只是把三个名字收进 `core/trace.ts`（写侧改引常量，写出的字符串逐字不变），
  本仓因此**无可观测行为变化** —— 记在这里是为了让人知道「跟了版本」而不是漏改。

## [0.3.1] - 2026-11-25

> **无行为变化。** 这版只为把 README 瘦身版刷上 npm（npm 页面上的 README 是 publish 时的
> 快照，0.3.0 那份还是 541 行的旧版），并把上游依赖下限写准。

### 文档

- README 从 541 行收到 239 行，深度内容拆进 `docs/`（`assets` / `cli` / `evals` /
  `invariants` / `operations` / `rsi`）。代码没动，所以测试与产物不受影响。

### 依赖

- `@migor/agentia` `^0.10.14` → `^0.10.15`。caret 范围本来就允许 0.10.15，**消费者侧
  装到的实际版本不变**，改动只是把下限写准（`CONTRIBUTING.md` 同步）。
  0.10.15 修的是「会话回写只看 `finalText`，结构化结果整段丢失」；harness 目前不给被测
  agent 声明 `resultSchema`，也从不读会话正文，因此本仓无可观测影响 —— 这条记在这里是为了
  让人知道「跟了版本但没有跟着改逻辑」，不是漏改。

## [0.3.0] - 2026-11-25

> **首个发布到 npm 的版本。** 下面 `0.1.0` / `0.2.0` 两节是仓库内的里程碑记录，从未上传
> registry —— 所以从 npm 看 0.3.0 之前没有历史，不是你升级时漏了两个版本。

### 新增

- **报告能表达「实际用过哪些模型」**：`EvalReport` / `CaseResult` 增 `models` 与
  `fallbackUsed`。`model` 是单值，而配了 fallback 链之后**一次 run 内部**就可能换模型 ——
  单值会把「A 降级到 B 才跑完」记成「用了 A」，于是 `sameModel` 判据静默失效：基线降级过、
  候选没降级，通过率差异被读成 agent 的进退步。
  三处证据全部现成（`llm.turn` 的 span 名就是模型 id、换环写 `llm.fallback { from, to,
  errorType }`、根属性 `config.fallbacks` 是**声明**链），所以不需要上游加接口，也不用改
  装配 —— 这一版**没有**接 fallbacks，只是让报告不再说谎。
  报告层**任一条用例没记就整体缺席**（与 `costKnown` 同一条纪律）：并集少一个模型得出的
  「两边一样」比「不知道」贵得多。
  `gate` 的 `sameModel` 改判**集合**（老报告退回单值），并新增 `modelNote` 并入 `reason`：
  集合不同、发生过降级，两条都会让通过率不再可读成改动效果。降级本身**不否决** ——
  否决权只给回归与成本。

- **`harness diff <A> <B>`**：两份 trace 差在哪。`harness trace` 回答「这次发生了什么」，
  `harness report` 回答「整体有没有变好」，人在修问题时问的是第三个问题。此前这个位置是
  空的：门说得出「case 3 从通过变失败」，说不出「第 2 回合少了 search」。
  用上游 `diffTraces`（配对是结构性的：`llm.turn` 只按 kind 配对、模型名降格成字段差，
  正是「换模型重跑」这个主用例）。缺侧写「仅 A 有」「仅 B 有」，不写成 `（无） → （无）`。
  `rsi` 在门否决且两边都有 traceId 时打印一行带前提的命令（需那两次跑都开了 `--keep-traces`）——
  刻意**不自动 diff**：评测默认不落 trace，自动版在默认配置下拿不到任何一条，会静默变成空操作。

- **用例可以声明走不走记忆**：frontmatter `memory_keys: [notes, profile]`。记忆一旦参与，
  「同一条用例两次跑结果不同」就是**设计如此**而不是抖动；用例不声明，评测与线上测的是不是
  同一个东西就无从判断。缝开在 run 级（`RunOptions.memory`，agentia 的语义就是 run 边界
  水合/回写），不是装配级。每次尝试各造一个空 store —— 上次尝试写进黑板的键若留下，重试
  就不是「同样条件再来一次」。种子只支持「空 store + 这些键」：格式等业务框架定下来再定。
  `RunOutcome` 同时增 `models` / `fallbacks`（可选，外部构造的 outcome 不必填）。

- **报告自带环境事实**：`EvalReport` 增 `model` / `harnessVersion` / `finishedAt` /
  `caseFingerprint`（全部可选，老报告照样能读）。`harness report` 会打印「模型 A → B ·
  agent · harness 版本」，发现不一致时给出警告。没有这四个字段时，「两份报告能不能比」
  只能靠假设 —— 换模型、改断言、升级 harness 都会让通过率变化被读成 agent 的进退步。
  `caseFingerprint` 覆盖名字 + 任务 + 后续轮次 + 断言 + 分组，但**不含文件路径**：
  把 `evals/a.md` 改名不该让两份报告失去可比性。
  `harnessVersion()` 从 `package.json` 读（不写常量 —— 常量要在每次发版时手工同步，
  漏一次就会让两个版本互相声称「同一个 harness」）。

- **`harness report --allow-case-set-change`**：用例集不同时显式只比交集。缺省拒绝
  （见下方修复），显式开这个口子等于声明「我知道分子分母变了」。

- **多轮评测**：eval 用例正文用一行 `<!-- turn -->` 分隔轮次，首段仍是 `task`、后续段进
  `followUps`。跑法走 agentia 的会话存储（`session: { store, id }`），历史由上游拼接，
  不是 harness 自己拼 messages —— 拼一套就等于评测的不是线上那条路。
  - 断言口径：文本判**最后一轮**，工具/token/迭代看**累计**；`turns` 记计划轮数，
    `failedTurn` 指出第几轮崩的。`expect_ok: false` 判的是整段会话。
  - 中间轮失败即中止：会话只在成功收尾时追加历史，失败轮不留记录，继续跑等于在
    真实会话里不存在的上下文上作答。
  - 超时 / 抛异常不再把整段会话的账单清零：已跑完那几轮的 token 与前缀成本留在报告里，
    并指出卡在第几轮。`--retries` 重放整段（新会话），只计成功那次尝试的成本。
  - 多轮用例拒绝 `harvest --from-report`（一条 traceId 对不上多段任务原文）；
    空轮次在加载期退出码 2。

- **跨轮自进化**：`harness rsi --rounds <n>` 连续跑，提案器每轮新建，资产每轮重新发现
  （复用快照会让第 2 轮基线用的还是改前正文）。`--max-cost` 是**整次运行**上限
  （`priorSpentUsd` 跨轮累加），不是每轮一份 —— 此前文档写「本轮」，与实现不符。
  没有可采纳改动就停；跑完才发现超限也记「预算用完」，否则会多跑一整轮基线才发现没钱。
  `--dry-run` 与 `--rounds` 互斥（资产不变，后面几轮只会重复第一轮）。

- **账本回灌提案器**：提案前读 `lessonsOf()`（账本里 `not_realized` / `reverted` 两类），
  以「已经试过、但没成立的方向」写进提示词，并明确要求换一种改法。此前提案器每轮
  从零开始，会把刚被门否掉的改法原样再提一遍 —— 白烧一遍评测钱，且看起来完全正常。
  `historyConsulted` 随轮次落盘（三态：缺席 = 没走到提案 / 0 = 有提案但无历史 / N = N 条），
  `rsi` 输出会打印条数。`reverted` 的教训原因取 journal 的回滚措辞而不是门结论 ——
  那条门结论是当初**通过**时写的，拿来讲失败会把成功理由说成失败证据。

- **回归监测 `harness rsi regress`**：拿最近一条采纳的 `candidate` 报告当基准，跑当前
  全集比对，指出「当初通过、现在挂了」的用例，有回归退出码 1。默认只报告；
  `--revert` 才回滚，且仍走 `revertLast` 的指纹校验（采纳后被人手改过就拒绝）。
  基准取自轮次记录而不是用 journal 的 `after` 重跑重建 —— 后者是「现在能不能过」，
  会把回归判成通过。手工采纳（`rsi accept --from`）也落轮次记录，否则手写提案的改动
  永远在监测之外；用例被删/改名记 `missingCases`（不算绿）；全部用例都跑崩时拒绝判
  回归（那不是退步，是基础设施故障，照它回滚会误伤正常采纳）。
  `rsi ledger` 也据此分开标注：dry-run 的「本会采纳」不再显示成 `rejected`/被门拒，
  回滚条目的门结论标成「采纳时」。

### 新增（生产可选的两道闸）

- **HTTP 面可以对外了（默认仍然不对外）**：`harness serve` 的路径改为
  `POST /v1/run`、`GET /health`（`/run` 保留为历史别名，行为完全一样）。新增
  `server` 配置段：
  - `server.apiKeyEnv`：不给 ⇒ 只接受回环地址；给了 ⇒ 必须带
    `authorization: Bearer <该环境变量的值>`。**配了但变量为空会拒绝启动** ——
    把空 key 当成「不用鉴权」是这类闸最典型的静默失效。
  - `server.maxQueue`（缺省 8，含在飞的那一个）：满了返回 `429` + `retry-after`。
    此前队列无上限，串行执行下请求只会越排越久，调用方拿到的是十分钟后的超时。
  - `GET /health` 免鉴权（探针要能打），多返回 `maxQueue` 与 `auth`（`key` /
    `loopback`），运维一眼看出这台机器挡没挡。
  - 鉴权在**读请求体之前**：没凭据的连接不该有机会占内存。
- **依赖改为 registry 版本**：`@migor/agentia` 从 `file:../agentia` 改为
  `^0.10.12`，CI 不再并排 checkout 上游仓。此前任何人都装不上这个包（仓库里的
  路径在别人机器上不存在），CI 也验证不到「别人装到的那一份」。

### 新增（AHE 三层）

- **`endpoint` 段：把「连哪个端点」变成可提交的配置**。此前换端点只能靠环境变量
  （`ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY`），于是「这个工程跑的是 DeepSeek 还是
  Anthropic」在仓库里看不出来。现在：

  ```json
  { "endpoint": { "baseURL": "https://api.deepseek.com/anthropic", "apiKeyEnv": "DEEPSEEK_API_KEY" } }
  ```

  `apiKeyEnv` 只写**变量名**，key 留在 `.env`（配置文件会被提交）。真实环境变量仍然
  优先于配置文件与 `.env` —— 命令行的显式设置永远赢。

- **`pricing` 段：给非 Anthropic 模型定价**，接到 agentia 的 `priceOverrides`。
  不给的后果是**静默**的（成本读数「未知」⇒ 回归门的成本判据退回 token、`rsi --max-cost`
  不生效），现在 `run` 会在结尾点明是哪一种。

- **`examples/starter/`**：一个接 DeepSeek 端点、能直接跑的完整工程。
- **`eval --keep-traces`**：注释里承诺过但一直没实现。现在可显式把每次评测的 trace
  落盘，并把 `traceId` 写进报告（失败用例会打印），供 `harness trace <id>` 回查；
  缺省仍不落盘。
- **`report --max-cost-growth`**：门早已支持成本阈值，此前只有 token 阈值能从 CLI 调。
- **eval 断言扩到十类**：新增 `expect_not_contains` / `expect_skills` / `expect_max_iterations`
  与 `expect_tool_counts`（精确调用次数）、`expect_tool_args`（入参子串）。此前「输出不得
  包含 X」「某工具必须调两次且带某参数」这类回归无法表达。工具事件提取收在
  `evals/tool-events.ts`，序列、次数、参数三种断言共用一份扫描，不再各扫一遍 trace。
- **`harness harvest <traceId>`**：把失败 trace 回流成 `evals/harvest-*.md`。trace 里没有
  任务原文，所以必须给 `--task` 或用 `--from-report` 从评测报告反查；前缀有歧义时拒绝，
  已有用例不覆盖。自动生成的断言只有 `expect_ok: true` —— trace 记的是实际行为而非正确行为，
  把当时调过的工具固化成断言等于把错误一起固化，结果类断言留给人补。
- **手写提案的 CLI 入口**：`rsi propose --from <json>` 登记、`rsi accept --from <json>` 采纳。
  提案来源可以是人，门不能变 —— 手写提案照样跑完整两遍评测与回归门，没有跳门的 `--yes`；
  `patch.before` 与当前正文逐字不匹配时，在验证层的乐观锁处就被拒。
- **`rsi revert [id]`**：指定 id 时必须是最近一条可回滚的采纳，否则拒绝。它是一道确认阀
  （防止期间又采纳了别的而误退），不是「退任意一条」—— 回滚依据仍是 journal 里的 before。
- **AHE 三层可观测：证据 / 决策 / 留出**。参考 Superagentic AI 的 harness 思路：
  - `harness evidence --from-report <报告.json>` 把报告 + traces 导出成 `overview.md` /
    `detail/*.md` / `raw/*.jsonl` 三层证据语料；原始 trace 不整坨进提示词，语料目录不覆盖。
  - 提案与采纳记录带 `manifest`（依据、假设、预测、风险），在验证之前生成；新增
    `harness rsi ledger [--json]` 把预测与 cycle 的实际门结果对账，被拒的尝试也进账本。
  - eval frontmatter 新增 `split: holdout`：归因与候选排序只看 train，留出集在赢家选定后
    只验一次（默认硬门），退步则整轮不采纳；`rsi accept --from` 也走同一条路。
    拼错的 split 与「全是 holdout」在加载期退出码 2。

### 新增（账本可修、成本账、读取层）

- **`harness rsi journal [--json] [--repair]`**：把 journal 变成能被看的对象。此前它
  只有写入侧，读取侧散在 `accept` / `regress` / `ledger` / `cycle` 四条路径上。

  `--repair` 只截**末行半截**，且先备份到 `journal.jsonl.bak-<ISO>`、截完用同一套
  解析再复核一遍才落盘。之所以不让读取侧「宽容跳过」：那会把「回滚基于不完整的历史」
  变成静默行为。而中间行坏了**不修** —— 结尾有换行却解析不了，是内容真坏了（手改、
  磁盘错误），自动化去截它只会把「数据坏了」变成「数据少了一行」。

- **末行半截不再让整条链路永久死掉**。append-only 文件被杀在写系统调用中间，只会
  产出末行半截（前面各行完整），那是「中断的追加」不是「历史损坏」。此前它让
  `rsi accept/regress/ledger/cycle` **一致地**抛原生 `SyntaxError`（`Unterminated
  string in JSON`，没有 `code`，没有修复建议），看起来像程序坏了。现在两种情形分开
  报：半截行指出「这不是损坏，跑 `--repair`」；中间行坏仍然拒绝，并且指出是第几行。

- **`cycles/*.json` 带 `schemaVersion`**。此前磁盘上的记录没有任何版本标记，字段
  一旦增删，读的一方只能靠「有没有这个 key」猜。老记录读进来按 0 处理（并现场迁移
  出 `timeMs`），新记录写 `schema: 2`。同时把 `cycles/` 的**四份读取实现**（`regress`
  的候选查找、`ledger` 的采纳历史、`rsi status`、`rsi regress` 的基准回溯）收成一个
  `readCycles()` —— 之前它们对坏记录的容忍度各不相同，同一份坏文件在不同子命令下
  表现不一致，是最难查的那种。

- **`GET /health` 多报 `assetsOnDisk` 与 `assetDrift`**。服务的 runner 用的是**启动时**
  的资产快照，而 RSI 采纳会在进程活着的时候改盘 —— 探针只报快照指纹时，运维看到的
  是一台「资产是新的」的旧进程。`assetDrift: null` 表示磁盘读不动（文件被删/frontmatter
  坏了），这也要能看见：进程还活着，只是它手里的资产来源没了。

- **取消信号贯通到提案器**。此前 `/v1/run` 超时或客户端断开时，signal 只传到执行层，
  提案器还在一个模式一个模式地调模型 —— 钱照花，结果没人要。现在 `ProposeContext.signal`
  直通 `app.run`，且每个模式循环开头都查一次 `aborted`。同时 `propose()` 的**花费**
  从「事后再读提案器的可变属性」改成随结果返回（`{ proposals, cost }`）：读完属性再
  问跑没跑成，中间有任何异常都会让那一笔钱凭空消失。

### 不兼容（库调用方）

- **`gate().sameModel` 的判据从「单值相等」变成「集合相等」**。单模型场景结果不变；
  跨模型的合法实验（「换个便宜模型还过不过」）在预置了 fallback 链时说法会变：以前
  两边主模型同名就判 `true`，现在按**实际尝试过的模型集合**判。想回到「只看主模型」的
  语义，就传没有 `models` 的旧报告（那条路仍在）。
- **`Proposer.propose()` 返回 `{ proposals, cost: { usd, known } }`**，不再是裸数组 +
  `costUsd` / `costKnown` 两个属性。实现自定义提案器的地方要改：`cost.known === false`
  表示这次花费**不可知**（不是 0）—— 预算闸只在这时为真时生效。
- **`acceptProposal()` / `acceptManually()` 返回 `{ entry, assets }`**（`writePatch` 同），
  `assets` 是落盘之后的资产快照。此前调用方（`rounds`）只能重新扫一遍磁盘来避开
  「下一轮还在用旧快照」—— 那是在替实现的缺口兜底，而不是设计。
- **`applyEndpointEnv()` 改名 `ensureEndpointEnv()`**。它的语义一直是「只填空位」：
  幂等、不覆盖真实环境变量、且是**进程级**的（同进程两个 config，第一个赢）。
  名字里带 `ensure` 是让「调多次没关系」这件事在调用点一眼可见 —— 现在有三处调用
  （CLI 入口、`createRunner`、`LlmProposer` 构造），看起来像重复劳动，实际是刻意的。

### 严格化（拼错就退出码 2）

此前这几类错全都表现为「配了但没生效」，症状出现在成本或通过率上，没人会往拼写上想：

- 配置顶层 / `endpoint` / `pricing` / `code` 的未知键（后者注释承诺过、实现漏了）；
- eval frontmatter 的未知 `expect_*`；非法 `expect_matches` 正则现在在加载期就炸，
  不再等用例跑到一半；
- CLI 未知 flag；`--timeout abc` 此前静默等于「不设超时」；
- `maxCostUsd` / `maxIterations` 必须是正数 —— `0` 在 agentia 里是「不设上限」；
- 手写提案 JSON 的未知字段、非法 `kind` / `target` / `id`（id 会当文件名用）、空 `after`。

### 修复

- **train / holdout 视图不再丢掉模型事实**：`splitReport()` 重建视图时没传环境，
  于是门在视图上比对时 `sameModel` 恒为「不知道」，而那本来是可确认的。
  **`caseFingerprint` 刻意不带**：它是整批用例的哈希，带进子集视图会让基线（全量指纹）
  与候选（只跑 train 得到的子集指纹）永不相等，每轮验证都被误判成 `case_set_changed`。

- **`/v1/run` 的超时从真正开始执行起算**。此前超时闸在**入队前**创建：队列深度 8 ×
  单任务最长 10 分钟时，排在最后的那个请求完全可能「还没开始跑就已经超时」，而它拿到
  的 504 会被读成「模型太慢」—— 那条排查方向是错的，改模型、改提示词都没用。

- **错误码 → HTTP 状态改成了穷尽的表**。此前是 if 链，默认落 `422`：于是「你的请求
  不合法」（该改请求）与「业务处理失败」（别重试）在客户端看来是同一个东西，而这两条
  的处置建议完全相反。现在 `run.bad_request` / `code.invalid` ⇒ 400、
  `run.payload_too_large` ⇒ 413、`rsi.gate_blocked` / `code.unapproved` /
  `code.conflict` / `rsi.no_baseline` ⇒ 409、配置与资产类 ⇒ 500。写成
  `Record<HarnessErrorCode, number>` 而不是带默认值的映射，是因为**新增错误码必须
  当场选一个状态**，缺键编译不过。

- **坏请求体不再报成「执行失败」**：不是合法 JSON ⇒ `400 + run.bad_request`，此前抛
  `run.failed`（422），调用方会以为任务跑过一遍。合法 JSON 但不是对象
  （`"abc"` / `[1]` / `null`）此前被静默收成 `{}`，调用方只看到「body 需要非空的 task」
  —— 真正的原因是他发的根本不是对象，现在直接 400 说清楚。

- **未分类异常不再回显内部 message**。它可能带绝对路径、上游响应片段甚至凭据片段；
  「内部为什么坏」该进服务端日志（一行 JSON 落 stderr），而不是进调用方的响应体。
  已知错误码的文案是**为调用方写的**，照旧透出。

- **用例集变了不再被说成「整体退步」**：加一条候选没做的用例，会让通过率的分母变大、
  通过率下降，此前门报 `pass_rate_dropped`「通过率下降 Xpt（整体退步）」—— 结论对
  （该拒绝），但**归因错**：这不是提案让 agent 变差，是基线过期了。照着这条理由去改
  提示词，会改一个不存在的问题。现在独立成 `case_set_changed`，指出哪些用例只在基线 /
  只在候选，并给出两条出路（重跑基线，或 `--allow-case-set-change` 只比交集）。
  只比交集时 token 与成本也只在**同一批用例**上算 —— 否则「多了几条用例的开销」会被
  读成「这条用例变贵了」。两条报告完全没有同名用例时是 `not_comparable`，不是 `pass`。
- **`sameCaseSet` 有两种「看不出来」**：两边都有 `caseFingerprint` 时按指纹判（能抓到
  「名字没变、断言改了」）；老报告没有指纹时只能确认名字相同 —— 这时返回 `undefined`
  表示「断言是否一致不知道」，与 `true`（确认一致）严格区分。
- **库用法下 `endpoint` 配置静默不生效**：`applyEndpointEnv` 此前只在 CLI 入口调用，
  直接调 `createRunner` / `runCycle` / `LlmProposer` 的库用户会踩「主 agent 走得通、
  技能子循环 401」的分裂故障（子循环各自现造默认 client，只读环境变量）。现在
  `createRunner` 与 `LlmProposer` 构造时都幂等落地一次 —— 不覆盖已有环境变量，
  CLI 已落过时是无操作。
- **已回滚的采纳不再被当成「还生效」**：journal 是 append-only（回滚只追加记录、不改原
  accepted 行），而「最近一条采纳」的三个读取点此前只看 `status === 'accepted'`。症状：
  回滚后 `rsi regress` 仍拿已作废的提案当基准，把「回滚的预期结果」报成回归；二次
  `rsi revert` 撞指纹校验，报「采纳之后资产又被改过」—— 真相是「已经回过了」，两者修法
  完全不同。现在「仍生效的采纳」只有 `journal.ts` 的 `liveAccepted()` 一个判法，「这条
  是不是回滚」只有 `revert-note.ts` 的 `isRevertEntry()` 一个判法；二次回滚的报错也
  区分「没有可回滚的」与「这个 id 已经回过」。
- **code 回滚条目补上 `reverted` 作废标记**：此前只能靠 reason 的「回滚了」前缀识别
  （前缀还不在任何接口里），与文本资产不同款。
- **账本靠文件名反解时间**：轮次记录现在自带 `at`（ISO 时刻）字段，`rsi ledger` 与教训
  排序按它走；`2026-11-22` 之前的旧记录没有该字段，回落到文件名解析（不会读不出来）。
  此前排序依赖 `cycleId` 的命名格式 —— 改一次命名就让解析静默失败并回落 0，最该被记住的
  教训被排到最后、在截取最近 N 条时被丢掉。
- **换端点后，技能与子 agent 子循环偷偷用回缺省模型**：agentia 的 capability loop
  继承 `client` 却不继承 `model`，装配层不显式传就会拿 `claude-opus-5` 去打 DeepSeek；
  真端点未必报错，但成本按 Opus 单价记（实测一轮 1158 token 记成 $0.02375，实际约
  $0.0006），`maxCostUsd` 会提前刹车。现在把工程生效模型与迭代上限一路传给所有子循环
  （资产自己的 `model` 仍优先）。真端点复跑后同样用量从 $0.024 降到 $0.00071。
- **RSI 提案器用回缺省模型、且花费不计入预算**：`LlmProposer` 只认构造参数的 `model`
  （CLI 从不传），与技能踩过同一个坑；它的模型调用也没进 `CycleBudget`。现在用与
  buildApp 同源的生效模型与价格表，并把提案花费（含「不可知」状态）回到轮次记录。
- **RSI 轮次记录改为原子写**（与 journal 同款 tmp + rename）：半截审计记录比没有更糟。
- **评测报告现在带每条用例的 `task`**：`harvest --from-report` 此前读的是报告里根本不存在
  的字段，而测试夹具手写这个字段制造了假绿 —— 真实报告上那条路径 100% 失败。现在
  `CaseResult.task` 由 `runOne` 透传，夹具也改成真实 `runSuite` 产出的报告。
- **手写提案补上「必须变好」门槛**：此前只要 `gate.ok`（「无变化」也算）就采纳，而自动
  RSI 还会拒绝「没有任何用例变好」的 no-op —— 同样的提案走两条路径结论不同。现在共用
  `verify.ts` 的 `isWorthAccepting()`，手写提案不会用 no-op 污染 git 历史。
- **`harvest` 写前查用例重名**（frontmatter 的 `name` 可能在子目录里已占用）；trace 前缀
  找不到或有歧义统一按用法错退出码 2；`FAILURE_KINDS` 改为运行时值导出（此前放进
  `export type`，`verbatimModuleSyntax` 会把整个导出擦掉）。
- **端点不报 usage 时成本被算成 `0`**：模型在价格表里时，上游按「0 token × 单价」
  算出 `costEstimate = 0`，与「真的一分没花」是同一个数 ⇒ `costKnown` 判成 true，
  预算闸与回归门一起静默失效。现在按 trace 里的 `usage.missing` 事件把这种情况折回
  `undefined`（literal 复制，有测试守着上游改名）。
- **「没有成本读数」的两种病因分开报**（`RunOutcome.costNote`：`unpriced` / `unreported`）。
  补救动作完全不同：一个是改配置，一个是换端点。此前都表现为「报告里少了个 `$`」。
- **eval 报告的成本缺失提示不再要求 `costUsd > 0`**：未定价时总成本恰好是 0，
  而按 `>0` 判会让最该看到这句话的人看不到它。
- **缺 key 时在开跑前报 config.invalid（退出码 2）**，而不是等第一次模型调用换回一个
  401（那时人先去怀疑端点、模型名、网络）。只对显式声明了 `endpoint.apiKeyEnv` 的工程
  生效，且只拦 `run` / `eval` / `rsi` / `serve` —— `lock` / `trace` / `report` 与
  `rsi status|revert` 不调模型，不该被凭据拦住。

### 工具

- **离线 e2e**（`npm run e2e:offline`）：`scripts/fake-anthropic.mjs` 说 Anthropic
  Messages 协议（SSE + `tool_use` 往返），驱动真实 `createAnthropicClient()` 跑
  `run` / `eval` / `rsi`。覆盖此前只能靠读代码相信的一层：fetch、SSE 拼装、重试退避、
  usage→成本换算。含故障注入（500 / 429+retry-after / 流截断 / 超时 / 不报 usage）
  与完整 RSI 闭环（归因 → 提案 → 验证 → 采纳 → 回滚，逐字比对）。CI 已接入。

  它立刻兑现了价值：上面那条成本 bug 就是它跑出来的。

  新增两条用例走**配置 + `.env`** 而不是环境变量 —— 只有这条路能证明配置里的
  `baseURL` / `apiKeyEnv` 真的接到了客户端上（对照：缺 key 时退出码 2）。

### 内部（依赖下限 0.10.14；trace 词汇改由上游供）

- **`@migor/agentia` 下限 `^0.10.13` → `^0.10.14`**：`^0.10.x` 的实际区间是
  `>=0.10.13 <0.11.0`，0.10.14 一发，CI 就会装新版而本地 lockfile 钉旧版 —— 那种
  「本地绿、CI 红」不值得赌一次。
- **删掉 `src/run/trace-events.ts`**（本地字面量副本），三处引用改为从 `@migor/agentia`
  import 同名常量：`run/cost.ts`（`USAGE_MISSING_EVENT`）、`run/model-read.ts`
  （`LLM_FALLBACK_EVENT` / `CONFIG_FALLBACKS_ATTR`）、`evals/tool-events.ts`
  （`TOOL_INPUT_EVENT`）。常量名与上游逐字相同，所以这次是纯机械替换。
  副本里另外三个（`TOOL_OUTPUT_EVENT` / `USAGE_PARTIAL_EVENT` / `CONTEXT_BUDGET_EVENT`）
  本仓从未读过，随之一起删除。
- **加两条架构守卫**（`tests/architecture.test.ts`）：`src/` 里出现这 7 个字面量就红
  （按代码区扫描，注释里的举例不算）；以及这 7 个常量在上游的**取值**必须与约定逐字一致。
  后一条的意义是：上游若改值，这是协议变更，得红在我们自己这里，而不是等两份跑分
  被拿来比较时才暴露。
- **测试夹具继续写字面量，这是刻意的**。夹具若也 import 常量，上游改名时夹具跟着变，
  「工具序列非空」「降级事件被读到」这些行为断言就永远绿 —— 夹具必须是独立证人。
  所以守卫只扫 `src/`。

## [0.2.0] - 2026-11-20

### 新增

**L2：代码补丁通道（`rsi/code/` + `harness patch`）。** L1 能修「模型理解错了」，修不了
「缺一个工具 / 校验太松 / 少判一个边界」—— 那些改动落在 TS 里。这一版把它补上，但补的
不是「让模型改代码」，而是**让改代码这件事可验证、可审批、可回滚**：

- `harness patch <diff>` 在 `git worktree` 沙箱里应用补丁并跑验证命令，缺省**不落盘**；
  `--yes` 才落盘，`--revert` 逐文件校验指纹后反向应用。
- 沙箱缺省在 `.workspace/sandbox/`（仓库内），用完即删：Node/npm 靠目录上溯解析依赖，
  搬到 `/tmp` 会让 `npm test` 因「模块找不到」假阴性。
- `parsePatch` 是补丁的唯一边界检查：绝对路径 / `..` / 二进制 / 无 hunk / 删除文件 /
  `---` 与 `+++` 不成对，一律 `code.invalid`。
- 落盘前只要求**补丁要动的文件**干净（不是整个工作区）：要求整树干净会让人开始绕过纪律。
- `JournalEntry` 增加 `kind: 'asset' | 'code'`，两条通道共用一条审计线索；`rsi revert`
  只回滚文本资产，`patch --revert` 只回滚代码，互不越界。
- 新增错误码 `code.invalid` / `code.verify_failed` / `code.unapproved` / `code.conflict`：
  「验证没过」与「没审批」是两件事，脚本要能分开处理。

**成本归因（真实美元）。** 此前只有 token，而 token 只是成本的代理。

- `RunOutcome.costUsd` / `CaseResult.costUsd` / `EvalReport.costUsd` 取自
  `trace.totalUsage.costEstimate`；`undefined` = 没有读数（脚本客户端，或模型不在价格表内）。
- `EvalReport.costKnown` 由**逐条**读数推导：任一条没定价就整轮不可比 —— 拿总和 `> 0`
  当「有读数」会漏判成本回退。
- 回归门判「没变好还更贵」时**优先用成本**（`costBasis: 'cost'`），成本不可比才退回 token
  （`costBasis: 'tokens'`）。换模型是合法提案，而 token 跨模型不可比。
- `harness report` / `eval` 的输出带上成本；无读数时刻意**不打印 `$0`**（那会被读成免费）。

**HTTP 面补齐（此前零测试）。**

- `POST /run` 返回 `costUsd`（无读数时 `null`，与 CLI 同口径）。
- 请求体超上限从 `422` 改成 `413`：这是「请求太大」，不是「内容不合法」——
  客户端据此决定截断重发还是改格式。
- `ServerOptions.client` 可注入模型客户端：没有这个口子，`/run` 的正常路径只能在有
  凭据时验证，而「串行闸真的在生效吗」只有并发两个请求时才看得出来。
- 8 条 HTTP 测试：`/health` 形状、`405 + allow`、`404/400`、`413`、正常路径、
  **并发峰值必须是 1**、关闭时等在飞的请求跑完。

**RSI 轮次预算闸。** 一轮闭环要跑两遍以上评测，真模型上这是最贵的一步；没有上限时
「花了 $12 什么都没采纳」很容易发生。

- `harness rsi --max-cost <usd>`（或配置 `maxCostUsd`）设本轮上限；基线一跑完就超限
  会**连提案都不提**（那一步也要调模型）。
- `CycleReport.costUsd` / `costKnown` / `budget` 如实记录：成本不可比时闸不生效，并把
  `costKnown: false` 写进记录 —— 不拿偏低的数字假装闸住了。

## [0.1.0] - 2026-11-20

首个可用版本。基于 `@migor/agentia` 的独立工程，不改上游。

### 新增

**资产层（`assets/`）** —— Markdown 即能力，纯文件、不依赖 agentia。

- 技能与 agent 两类资产，两种布局都认（`x.md` / `x/SKILL.md`）。
- `name` 在**两类之间**唯一：技能与 agent 会进同一张模型工具表，撞名会让模型随机选。
- `harness.lock.json` 记录 `{ kind:name → version + fingerprint }`，`lock --check` 是 CI 门。

**装配与执行（`run/`）**

- 技能正文即子循环 system（走 `runCapabilityLoop`），子 agent 走 `subagentToTool`。
- `subagents: [x]` 把 agent 变成可委派工具；装配期做环检测（A→B→A 立刻报错）。
- 能力清单语义：`tools` 未声明 = 全部技能，声明 = 精确清单，`tools: []` = 一个都不挂。
- 每次 run 的 trace 带 `harness.assets` / `harness.agent` 标签，归因先看资产有没有变。

**评测台（`evals/`）**

- 用例是 Markdown，断言从 trace 读：文本、工具序列（子序列匹配）、收尾原因、token 上限。
- `--timeout` / `--concurrency` / `--retries`：超时按失败记；并发保序；**只有「跑崩了」才重试**
  —— 断言失败重试等于用采样次数掩盖问题。
- `EvalReport.skillHits`：每个资产被多少条用例走过。这是提案选目标的数据来源。

**RSI 闭环（`rsi/`）**

- 采集 → 归因（规则式，不用模型）→ 提案（模型）→ 隔离验证（内存 `AssetSet` 副本，零副作用）
  → 采纳/回滚。
- **提案按数据选目标**：改「走过这些失败用例的资产」，而不是固定改第一个 agent。
- 回归门是纯函数、字典序 + 硬否决；它是 RSI 唯一的否决权，且在 RSI 可写范围之外。
- 一轮最多采纳一个（单变量才有归因能力）；每条提案的失败不拖垮整轮（跳过并回执）。
- 每轮落盘 `.workspace/rsi/cycles/<cycleId>.json`（dry-run 也写），采纳写 `journal.jsonl`。

**CLI 与 HTTP**

- `init` / `run` / `eval` / `report` / `trace` / `lock` / `rsi` / `serve`。
- 退出码是契约：`0` 正常，`1` 没达标，`2` 配置/资产错。
- `serve`：串行执行、请求体上限、单请求超时、优雅关闭。

### 已知边界

- RSI 只改文本资产（L1），不改 TS 代码（L2）。
- 不做并行分支编排：并行留给工具层（`maxToolConcurrency`）。
- `suspended`（等审批/等时刻）不在 harness 层处理，交给外层 run 的 `approvals`。
- 依赖 `@migor/agentia` 走本地路径 `file:../agentia`（上游尚未发布到 npm）。
