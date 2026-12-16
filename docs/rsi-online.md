# 线上 RSI：把「改本地示例」变成「改线上多 agent」

> 触发问题（2026-12-08）：现在的 RSI 都在 `examples/` 里改**本地数据**，本质是
> 「自己造一个工程、自己造用例、自己判自己」。`agentia-service` 这种真服务上线之后，
> 多 agent 的资产要怎么被同一个闭环持续改进？

## 一、先说清楚现在到哪一步了（不是从零开始）

线上化的地基有一半已经在两个仓里了，先把已具备的钉死，否则会重复造：

| 能力 | 在哪 | 现状 |
| --- | --- | --- |
| 提示词外置 + 原子重载 | service `agents[].prompt` / `POST /admin/reload` | **有**。换表是一次性的，不会有「换了两个、第三个还是旧的」 |
| 「线上跑的是哪一版」可问 | service `GET /admin/prompts`（正文 digest） | **有**。harness 侧做**三方对账**（服务 = 映射文件 = harness 资产） |
| 候选写进去 + 写不进去就拒 | harness `rsi --remote`（`RemoteStager`） | **有**。两阶段提交 + 崩溃回收（`pending.ts`）+ 还原后重载 + digest 复核 |
| 线上 trace 带提示词版本 | service trace `promptVersion` 标签 = digest | **有**。这条比看上去重要，后面所有判据都靠它 |
| 评测流量不污染线上指标 | service `eval-` 租户前缀 + 指标在 trace→记账那一跳过滤 | **有** |
| 评测库与线上库分离 | service `store/index.ts`（两个部署单元各一份 DSN） | **有**（ADR 要求） |
| trace → 用例 | harness `harvest <traceId>` + `rsi case draft`（红/绿双跑把关） | **有**，但**只能吃本地 trace** |
| 门 / 留出集 / 回归 / 账本 / 预算 | harness，远程模式下复用同一个 runner | **有** |

**缺的不是「线上化」这三个字，缺的是两件很具体的事：**

1. **候选与线上并存**。现在远程 staging 是「把候选写到**线上唯一那份**提示词，验证期间
   服务对外提供的**就是候选**」（`remote.allowStaging` 是给这件事签的字）。这在单 agent、
   低流量、有人盯着的场景下可以接受；多 agent 生产环境不可接受。
2. **标签从哪来**。线上没有 ground truth：trace 记的是**实际行为**，不是**正确行为**
   （`rsi.md` 里 `harvest` 那个坑已经写死这条）。照失败 trace 起草会写出「它当时说了 X」
   这种修复前也绿的断言 —— 所以 `rsi case draft` 才强制红/绿双跑。

## 二、目标形态：影子租户，而不是「改线上那份」

```
线上租户  ── 已发布版本（digest A）───────────────► 真业务工具
eval-*    ── 候选版本（digest B，只在影子槽）─────► 录放工具（无外部写）
              ▲
              └── harness rsi --remote：baseline(A) vs candidate(B)，同一批用例
```

服务侧需要的最小改动：**把「一份活快照」改成「按租户选快照」**。`Registry` 已经是
「内存表 + 原子换表」，加一个 `variant → snapshot` 的映射就够了，不涉及引擎改造。
本来就有 `eval-` 租户这层隔离，候选挂在它下面是最省的做法 —— 不需要第二套部署、
不需要蓝绿、也不用按请求随机分流（同一会话在版本间抖动会让指标没法读）。

### 四条判据（都能机械检查，不是原则）

| # | 判据 | 怎么验 |
| --- | --- | --- |
| 1 | **整轮 RSI 期间线上不受影响** | 预检时（任何写之前）钉住**不带 `?variant=`** 的整表 digest，之后每次写入/还原后各核一次、收工再核一次；任一次不符即整轮作废（抛错，不是警告）。已落地：`verify/online-guard.ts` |
| 2 | **候选真的生效了**（否则测的是旧版本） | 影子侧跑一条探针请求，`promptVersion` 必须等于候选 digest —— 这是现有 `assertLive` 的租户化版本 |
| 3 | **影子执行没有外部副作用** | 影子租户的工具层只允许录放/只读；判据是「影子执行期间对外部系统的写为 0」，用工具层写审计或 effects 观测出数 |
| 4 | **采纳 = 发布，且可回滚** | 采纳后先写版本记录（编号 + digest + 提案 id），再推远端；回滚只需「按编号推回上一版」一条命令，且回滚本身也被账本记下 |

判据 1 与 2 是**同一枚硬币的两面**：只验 1（线上没变），一个完全没生效的候选也能满分；
只验 2（候选生效了），线上被改坏了也看不出来。这一对缺一个，闭环就会在「静默无效」和
「静默生效」两个方向上退化。

## 三、用例从哪来：线上没有「正确答案」，只有信号

这是线上 RSI 最硬的一块，不能靠「把线上请求存下来当用例」糊过去。可用的标签只有四类，
按可信度排：

| 信号 | 为什么可信 | 怎么变成用例 |
| --- | --- | --- |
| **人工接管 / 转人工** | 有人判定这次不该由 agent 独自完成 | 接过的那一段对话就是失败样本；红线是「接管后人工做了什么」，那才是期望 |
| **用户重问同一件事**（含改述） | 上一轮的答案没解决问题（弱信号，需去重） | 两轮拼成一条多轮用例；期望取「用户最后接受的那版」 |
| **工具报错 / 下游拒绝** | 外部系统给的硬判定，不需要人来标 | `expect_effects` 为主（环境观测级），文本断言只作辅助 |
| **工单改派 / 结论被推翻** | 业务侧事后证伪 | 最有价值也最少；一条能抵十条弱信号 |

明确**不可用**的：用户点了「踩」、模型自评、trace 里「跑完了没报错」。前两个是模型给模型
打分（`case audit` 会把它们算成软判据），第三个只能证明「没崩」。

配套两条纪律：

- **留出集按时间切**（时间桥）：线上流量是持续流，用「过去」造的用例验「未来的资产」才有
  意义。同一周的流量既进用例又进留出集，等于自欺。
- **难度带**：只从失败样本起草，会把用例集压成「全是难题」，通过率再涨也说明不了线上；
  每批要混入「线上本来就过」的样本作为对照（这与探针里「必须有必须放行的对照」同一条道理）。

## 四、多 agent 的作用域

一个 RSI 循环改哪个 agent，是产品决策而非实现细节。四种作用域，代价递增：

| 作用域 | 一轮改什么 | 必须同时验什么 | 现在的支持 |
| --- | --- | --- | --- |
| 单 agent 正文 | 一个 `agent:<id>` | 它自己的用例集 | 有（`--agent` + `runSuite`） |
| 业务技能 | 一个 `skill:<id>` | 命中该技能的用例（`skillHits`） | 有 |
| 意图层路由 | `intent` / `agent.description` | **必须有 `route` 用例**，否则「通过率不变」什么都证明不了 | 有，但本地 runner 路由恒等 ⇒ 只能 `--remote` |
| 委派链（改 A 破 B） | 一个 agent，但要跑 B 的用例 | 装配签名 + 跨 agent 回归集 | **部分**：判据在，跨 agent 的回归集要人指定 |

多 agent 真正的风险不是「改坏了」，而是**改好了自己、改坏了上游**：把 `agent:triage` 的
措辞改得更强势，它自己的通过率会涨，同时把本该派给 `agent:billing` 的请求抢走。这在
harness 里叫路由塌陷（探针 `route-collapse` 就是这条），线上表现为「某个 agent 的流量
突然翻倍」——所以线上判据里要有**派单分布**，而不只是通过率。

预算也要分域：现在一轮 RSI 一个 `--max-cost`。多 agent 下会变成「谁先跑谁花完」，
所以要么按 agent 定额，要么一轮只动一个作用域（推荐后者，单变量原则已经在门里了）。

## 五、分阶段落地（每阶段一个可执行判据）

| 阶段 | 内容 | 判据 | 改哪 |
| --- | --- | --- | --- |
| 0 | 线上身份可问、漂移可查 | 已有：三方 digest 对账 | — |
| 1 | **影子租户**：`variant → snapshot`，候选只挂 `eval-*` | 判据 1 + 2（线上 digest 不变 / 影子 digest = 候选） | service 小改 + harness `RemoteStager` 加租户维度 |
| 2 | **标签回流**：四类信号 → `harvest` → `rsi case draft` 红绿把关 | 每条新用例都有红跑失败、绿跑通过两行记录 | harness（**已落地 OTLP 摄入**，见下）+ service 留 trace |
| 3 | **录放工具**：影子执行只读/回放 | 判据 3（影子期外部写 = 0） | service 工具层 + 录放夹具 |
| 4 | **发布闸**：版本记录 + 金丝雀（按租户比例）+ 指标回归（**已落地**，见下） | 判据 4 + 「线上成功率不降」 | harness 账本 + service 版本槽 |
| 5 | **多 agent 分域**：一轮一个作用域 + 跨 agent 回归集 | 派单分布不塌陷（复用探针判据） | harness |

**阶段 1 已落地（2026-12-08）**：service 侧 `variants.<name>.tenants` + `PUT/GET
/admin/prompts?variant=`（commit `b1264cd`），harness 侧 `remote.variant` 接线
（写/核对/预检三处都带 `?variant=`）。判据 2 的可观测形态已经有测试钉住：
影子租户请求的 trace `promptVersion` = 候选 digest，普通租户 = 已发布 digest。

判据 1 也已做成自动核对（原计划的「每轮前后各读一次」落成了更严的形状）：

| 时点 | 读的哪张表 | 不符时 |
| --- | --- | --- |
| 预检（任何写之前） | 已发布（不带 `?variant=`）| 钉住基线 |
| stage 之后 | 同上 | 抛错 → 走中止路径，把线上写回原字节 |
| restore 之后 | 同上 | 抛错（这一轮的还原没成功） |
| 采纳后的 push 之后 | 同上 | 抛错 |
| 收工（`rsi` / `rsi --watch` 退出前） | 同上 | 抛错，退出码非 0 |

两处偏离原计划的理由：

- **钉在 stager 上而不是 `runCycle` 里**：轮次首尾各读一次只能证明「两头一样」——
  中途被改、收工前改回去，读数依然漂亮。接在每一次写之后，才等于「每次落笔都被看着」。
- **比整张表而不是比若干个 agent**：新增/消失一个 agent 与改正文同等严重，而前者在
  任何单条 digest 上都不体现。`compareTables` 按并集取键，就是为了这一条。

读数形态（影子模式才有；单槽模式没有这条判据，因为改线上就是它的工作）：

```
线上（已发布）摘要已钉住：agent:main 3f2a1b0c9d8e
...
线上（已发布）摘要全程未变：agent:main 3f2a1b0c9d8e
```

报错文案不长，但它同时是「这一轮为什么不能算数」的解释与下一步：三种原因（变体名没配 /
租户前缀为空 / 有人手工改了线上）在客户端看起来一模一样，只有读一次不带 `?variant=`
的表才能区分。

两处可复核的落点（都不调模型、零成本）：

| 命令 | 验什么 | 需要什么 |
| --- | --- | --- |
| `npm run e2e:variant` | **跨仓契约**：真起一个 agentia-service（tsx 跑源码）+ 产物侧 `RemoteStager`，验正文指纹是同一个算法、`?variant=` 写读同一张表、reload 后 GET 立刻读到新 digest、线上文件字节不变 | 同级的 `../agentia-service`（或用 `SERVICE_DIR` 指） |
| `deploy/nas/verify-online.mjs` | **部署产物**：容器里起一个冒充 `/admin/prompts` 的小服务，正常模式必须读数「全程未变」，忽略 `?variant=` 的模式必须抛错并写回 | 只有 `/app`（NAS 上一次容器跑完） |

跨仓那条特别值得留：两个仓各自的测试都只覆盖自己那一半（本仓对着假服务、service 对着
假 harness），而真正会漂的是两者之间的契约 —— 指纹算法差一位，预检就永远报漂移，而两边
的测试全绿。

阶段 1 是分水岭：在那之前，`rsi --remote` 只能当「有人在旁边盯着的在线实验」；之后才谈得上
「持续改进」。阶段 2 决定闭环有没有原料 —— **没有标签回流，线上 RSI 就是拿九条手写用例
反复过拟合**。

### 阶段 2 的第一截已落地（2026-12-16）：OTLP trace 摄入

线上 trace 缺的从来不是导出（agentia 的 `createOtlpExporter` 早就能发），而是 harness
**收不到**。现在 harness 的 `serve` 提供：

- `POST /v1/traces`（OTLP/JSON，控制面鉴权）：`otlp-invert.ts` 把 `resourceSpans` 反投成
  内部 `Trace`，`otlp-store.ts` 追加进 `traces.jsonl`（与本地 `--keep-traces` 同一个文件，
  于是 `harness trace` / `harvest` / `evidence` 无需改动即可读）。幂等：内容指纹索引在
  `.workspace/otlp/seen.json`，OTLP 导出器重发整批不会重复落盘。
- `GET /api/traces?limit=&status=ok|error`：trace 摘要（状态、span 数、工具调用数、
  token/成本、root 上的 `promptVersion`），线上失败与本地评测失败同处可查。
- `POST /api/traces/:id/harvest`（需 `task`）：与 `harness harvest` 同一个 `harvestCase`
  口径，生成 `evals/<name>.md`（`expect_ok: true`，撞名 409）。
- service 侧补了 `OTEL_EXPORTER_OTLP_HEADERS`（`k=v,k2=v2`，值 percent-decode）：
  harness 的控制面要 Bearer，没有它导出器只能吃 401。

```
# service 侧
OTEL_EXPORTER_OTLP_ENDPOINT=http://harness:8787 \
OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20<token>" \
  agentia-service ...

# harness 侧
harness trace <traceId>        # 看这条线上 trace
harness harvest <traceId> --task "……"   # 或 POST /api/traces/:id/harvest
```

如实记下的边界：**OTLP 导出是有损的** —— `span.kind` 一律 INTERNAL（按「根 → run；
带 chat/usage → llm.turn；其余 → capability」反推）、id 保持线缆形态（trace 32-hex /
span 16-hex，不还原内部 UUID）、事件 body 的嵌套对象保持字符串。对 `harvest` /
`evidence` 够用，但不假装与本地 trace 逐字段相同。

大数据集的「线上失败样本 → dataset 人工标注」仍然复用既有路径：`harvest` / 数据集
`PUT .../labels` → `POST .../harvest`，本轮不加新的数据导入形状。

### 阶段 4 已落地（2026-12-16）：发布账本 + 金丝雀 + 自动回滚

把「采纳 = 发布，且可回滚」做成可核对的形状：

| 块 | 落点 | 读数 / 形式 |
| --- | --- | --- |
| 发布账本 | `src/rsi/accept/releases.ts` → `.workspace/rsi/releases.json` | 每次 `publish` / `canary` / `rollback` 记一条：槽名、远端地址、资产目标 → 正文 digest（`bodyDigest`，与服务 trace `promptVersion` 同算法）、提案 / 周期 id、回滚指向的上一版 id；坏文件报 `rsi.bad_record` 不静默跳过 |
| 发布任务 | `release` job（`POST /api/releases`、`POST /api/jobs` kind=`release`） | `action: publish` 把当前资产推到远端槽（配了 `variant` 记 `canary`）；`action: rollback` 先 `revertLast`（指纹校验，采纳后被人手改过就拒）、再按需推回远端、记一条 `rollback` |
| Web 闭环接远端 | `POST /api/loop` 的 `remote` 与 `autoRollback` | 闭环每轮 eval / rsi 带 `remote` 跑（只读评测放行 `needsStaging:false`，rsi 写入仍过 `allowStaging` 门）；采纳后验证 `deltaPassRate < 0` 且 `autoRollback`（缺省开）→ 调 `rollback` 步骤 → 阶段 `rollback`，`stopReason: 'rolled_back'`；回滚失败落 `error`，不假装成功 |
| service 金丝雀 | `variants.<name>.percent` | 没命中 `tenants` 前缀的租户按 FNV-1a 稳定分桶（`variantBucket(tenant) % 100`），按配置顺序占区间；各变体 `percent` 之和 ≤ 100（超过抛 `ConfigError`）；命中前缀的仍优先 |
| 配置 / 账本视图 | `GET /api/releases`（鉴权） | `{releases, remote}`；`remote` 摘要 `{url, variant, allowStaging, prompts}`（没配为 `null`），闭环页同一个形状（`GET /api/loop` 的 `remote`） |

判据 4 的可核对形式：账本 digest 与线上 trace 的 `promptVersion` 同算法，可直接对上；回滚不是另开一条路，而是「又发布了一次上一版」，所以账本上能看到「采纳 → 发布 → 回滚」整条线。发布与回滚仍是人显式按下的动作（页面按钮 / job），不自动上线。

## 六、现在**不**做的事

- **线上自动采纳（无人签字）**：门再严也是统计判据，而线上错误的代价不对称（一条坏提示词
  影响的是全部租户）。采纳要保留一个「人按下按钮」的动作，成本极低。
- **用线上流量当留出集**：会让留出集被候选间接看过，等于取消留出集。
- **多臂老虎机式自动调参**：单租户样本量远小于噪声（`rsi-ledger` 的 +6.7pt 就是噪声），
  bandit 会把噪声当收益并锁死在偶然好的一条上。要在线学习，先有指标级的信噪比。
- **一次改多个 agent**：与门里的单变量原则直接冲突，且出了问题无法归因到某一个改动。

## 七、和现有四条口子的关系

四条口子（探针 / 可归因率 / 证据表 / 判据盘点）在线上化之后仍然是**入口处的质检**，
不是替代品：

- 探针钉的是判定链（线上化后判定链不变，所以照旧能跑）；
- 判据盘点会立刻指出「线上回流来的用例有多少条是软判据」—— 阶段 2 的产出必须过这一关，
  否则回流越多，假绿越多；
- 证据表会把「线上轮次」与「示例工程轮次」并排放，但**别混着比**：线上轮次的预算是真钱，
  示例工程的预算是玩具钱。
