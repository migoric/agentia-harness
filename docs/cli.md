# 命令与退出码

## 工程

```
harness init [目录]     生成最小工程（含锁文件）
harness lock            按当前资产重写锁
harness lock --check    校验资产与锁一致（CI 用），不一致退出码 1
```

## 运行与观测

```
harness run <任务>      跑一次；打印结果、token、命中技能、traceId
harness trace <traceId> 打印那次运行的 span 树（可用前缀）
  --tail <n>            只看 traces.jsonl 最后 n 条（大文件用）
  --json                输出原始 trace
harness diff <A> <B>    两份 trace 差在哪（run 级 + span 级；id 可用前缀）
  --tail <n>            只看最后 n 条
  --json                输出结构化差异（TraceDiff）
```

`harness trace` 的存在理由：RSI 归因读的是**汇总**（失败模式、命中统计），人查问题读的是**链路**（谁调了谁、在哪一步炸的）。没有它，`.workspace/traces.jsonl` 只是一堆没人会去 grep 的日志。

`harness diff` 接着回答第三个问题：**这两次差在哪一步**。门只说得出「case 3 从通过变失败」，说不出「第 2 回合少了 search」——后者才是能改的东西。两条 trace 都从 `traces.jsonl` 按 id 前缀取（所以要 `--keep-traces` 才有），差异分 run 级（status、用量、根属性如 `model`）与 span 级（谁多了一步、哪个字段变了、谁只剩一侧）。`rsi` 在门否决时会顺手打印该跑哪条 `diff` —— 只给命令不自动执行：默认不落 trace 时自动版拿不到任何一条，会静默变成空操作。

## 评测与报告

```
harness eval            跑评测集；有失败退出码 1
  --save [文件]          存报告，供 report 对比；**不带路径就写 `.workspace/reports/`**
                         （看板读的就是那个目录 —— 给了路径就一定进不了看板）
  --only <a,b>          只跑这些用例
  --timeout/--concurrency/--retries   见 evals.md 的三个旋钮
  --repeat <n>          每条用例重复采样 n 次（缺省 1）。≥3 才算显著，2 次只能说「看见了」；
                        抖动与「坏过没有」的判定都读它（`passedValid` 口径见 rsi.md）
  --no-history          不把这次写进 `.workspace/evals/history.jsonl`（试跑时用）
  --keep-traces         把 trace 落盘（默认不落；失败用例报告里带 traceId）
  --remote <url>        把评测打到**服务**上（A2A），判据/报告/回归门完全复用；
                        本地不调模型，所以不需要本地模型凭据
  --token-env <NAME>    远程凭据所在的变量名（缺省 HARNESS_REMOTE_TOKEN）—— 只与环境变量配合，
                        不接受命令行明文（那会进 shell history 与进程列表）
  --remote-world        声明服务会在 A2A metadata 里带回世界快照。带 expect_effects 的用例
                        在远程模式下靠它才放行（不声明则预检拒绝，而不是跑成一片红）；
                        声明了而某轮没报，那一条判失败 —— 「验不了」不是「验过了」
  --judge [模型名]      开清单式判官（给用例的 judge 清单逐条判 yes/no）。默认只留读数、
                        不进通过率；配 judge_gate 才参与判定，且必须先过校准。
                        只写 --judge 不带值时用被测对象同一个模型（会有自偏好，报告记这笔代价）
harness benchmark       基准跑分：同一套冻结用例上多模型 × 多 agent 同台跑分
  --models <a,b>        候选模型（每个一个 arm；缺省用工程配置的模型）
  --agents <a,b>        候选 agent（与 models 交叉；多 agent 工程必须给）
  --only <a,b>          只跑这些用例（名单冻结进跑分记录）
  --repeat <n>          每条用例重复采样 n 次（缺省 1）
  --concurrency <n>     并发跑几条（缺省 1：串行，成本与耗时读数干净）
  --timeout <ms>        单条用例超时（超时按失败记）
  --retries <n>         只对「跑崩了」重试几次
  --judge <模型名>      判官模型（所有 arm 共用同一个；不给值会报错）
harness dataset         数据集资产（evals/datasets/<name>/：DATASET.md + rows.csv）
  harness dataset list  列出现有数据集、无效目录与最近采集
  harness dataset show <name>   看列、行、引用它的用例模板与历史采集
  harness dataset run <name>    按数据集的行逐条跑 agent 收集输出（不做断言，落 .workspace/datasets/）
  --only <a,b>          只采集这些行（行主键）
  --concurrency <n>     并发采集几行（缺省 1：串行）
  --timeout <ms>        单行采集超时（超时记失败，不重试）
  --retries <n>         只对「抛错 / 收尾异常」的行重试几次
harness report <基线.json> <候选.json>   两份报告比一次并过门；门不过退出码 1
  --max-token-growth <r> / --max-cost-growth <r>   两种门阈值
  --allow-case-set-change  用例集不同时不拒绝，只比对同名用例（缺省拒绝）
  --no-history          不在历史账本里多记一条对比结论
harness history         用例级历史：每条跑过几次、最近怎么走的、有没有抖动
  --tail <n>            只看最近 n 次运行（缺省全部；抖动判定固定看最近 20 次）
  --check               有抖动用例就退出码 1（CI 用：判定集里不该有不可信的成员）
harness balance         查账户余额（DeepSeek `/user/balance`）。RSI 的未定价模型靠它对账，
                        美元闸的下界就是从余额差额推出来的
  --json                机器可读输出
harness harvest <traceId>  把一条 trace 回流成 evals/harvest-*.md 回归用例
  --task <文本>         任务原文（trace 里没存，必须外来）
  --from-report <文件>  或从 eval --save 的报告按 traceId 反查
harness evidence        把评测报告导出为三层证据语料（overview/detail/raw）
  --from-report <文件>  eval --save 的报告（带任务原文与 traceId）
  --id <名字>           语料 id（已存在则拒绝覆盖）
```

## RSI

```
harness rsi             跑一轮闭环
  --rounds <n>          连续跑 n 轮（每轮最多采纳一个；预算跨轮共享）
  --dry-run             只验证不落盘（记录仍写盘，供人审；不能与 --rounds 同用）
  --max-modes <n>       最多给几个失败模式提方案（缺省 3）
  --max-verify <n>      最多验证几个提案（缺省 3；不含「首选被否换目标」那次备用尝试）
  --search <n>          候选搜索（1–6）：扩池到 n 条候选、全验、同目标互补合并、按 Pareto 选赢家
  --max-cost <usd>      整次运行的总预算（含提案、基线、候选；--rounds 下跨轮共享）
                        是「开下一个花钱阶段之前」的闸，不是精确上限：单次验证最多
                        多跑一条用例。被截断的报告标 skipped，gate 判 incomplete
  --max-tokens <n>      整次运行的 token 上限（模型没定价时美元闸读不出数，靠它兜底）
  --ablate              消融对照：对被调用过的技能各提一条「整份退役」提案（机械提案，不走模型）
  --max-ablate <n>      本轮最多验证几条消融提案（缺省 1，不占 --max-verify）
  --ablate-min-gain <x> 消融采纳的降幅下限（成本或 token，缺省 0.1）
  --no-promote          不把留出集抓到的用例转成 train（缺省会转：只增加约束，不改断言）
  --shrink-every <n>    连续 n 条改动没让资产变小，就强制下一轮只接受净简化提案（缺省 5）
  --knobs <l1|l2|l3>    放开结构旋钮（缺省只改正文与数值策略）：l1 description、
                        l2 再放开 tools（可减，加只能加已存在的）、l3 再放开 model。每级都有前置条件，
                        不满足就在跑评测之前拒掉（见 rsi.md）
  --require-approval <l1|l2|l3>
                        达到这一级的结构改动**不自动落盘**，写一条待批（缺省 l3 = 换模型要人批）。
                        放行：rsi accept --pending <id>（不需要模型凭据；资产被改过就拒）
  --timeout/--concurrency/--retries   见 evals.md 的三个旋钮
  --repeat <n>          每条用例重复采样 n 次（与 eval 同一个旋钮：基线与候选必须同值，
                        否则两边的通过率差里混着采样噪声）
  --judge [模型名]      开判官。基线 / 候选 / 留出集 / regress 用的是同一份，所以
                        一次给就处处生效 —— 只给一半会让两边差出「判官的口味」
  --remote-world        远程轮次也带回世界快照（带 expect_effects 的用例要用）
harness rsi doctor      开跑前体检：锁 / 采纳中间态 / 待批队列 / **上次停手** / 远程候选 /
                        journal / 轮次 / 留出集 / 预算
                        （有阻塞项 exit 1；不花一分钱、不需要模型凭据）
harness rsi status      采纳历史
harness rsi ledger      决策账本：预测 vs 实际结果（--json 输出）
harness rsi evidence    历次改动的成本与产出排成一张表：每轮失败数 / 验了几条 / 采纳 /
                        翻转几条 / 留出集结论 / token / 美元，外加「每美元翻转数」
                        （只按**读数完整**的轮次算比值；下界标 `~`。只读，不需要凭据）
harness rsi probe       把判定链在一组固定输入上跑一遍，逐条核对结论（7 条：5 条必须拒、
                        2 条必须放行 —— 后者防「什么都拒」的退化）。零成本、不调模型，
                        所以能在**部署产物**上重跑：不一致就说明打包/编译出了问题
                        退出码：有一条不符就是 1
harness rsi journal     采纳日志（--json 输出）；中途崩过留下的半截末行会指出
  --repair              截掉半截末行（先备份；截完必须能读通，中间行坏了不修）
harness rsi --watch     常驻推进轮次（单实例锁 + 心跳 + 节流；写权限只在进程里）
  --every <s>           轮与轮之间的间隔秒数（缺省 900）
  --max-rounds <n>      最多跑几轮
  --until <时间>        到这个时刻就停（ISO 或 2026-11-29T08:00）
  --on-stop <命令>      停手时把 {at,reason,rounds,costUsd,...} 一行 JSON 喂给它的 stdin
                        （webhook / 告警脚本的壳）。不论有没有它，停手都会落一条
                        .workspace/rsi/stops.jsonl —— 先落盘、再外呼
  单轮失败不退出：退避重试，连续 3 次才停（`stopReason: error`，退出码 1）
  预算跨进程连续：累计落在 `.workspace/rsi/spend.json`（24h 滚动窗口）
harness rsi regress     采纳之后那些用例还通过吗（有回归退出码 1）
  --remote <url>        对**服务**做回归检查（远程模式下必须带：否则测的是本地那份，
                        而线上到底怎么样没人知道，报告却是一份绿）
  --revert              检测到回归就自动回滚（仍过指纹校验）
harness rsi revert [id] 回滚最近一次采纳；给 id 可防期间插入了新采纳
harness rsi case draft --case <名字>[,<名字>]   从最近一次采纳起草断言（红绿双跑：修前必红、修后必绿）
harness rsi case draft --mode <模式id>          对**某个失败模式下的全部失败用例**一次起草
  --from <id>           指定修复来源（缺省 = 最近一条仍生效的采纳）
  --max-assertions <n>  一次最多几条（缺省 4；写多了红绿更容易碰巧成立）
                        参数化用例（`variants`）传**行名**（`refund[1701]`）：断言写回模板，
                        红跑那一行、绿跑全部数据行（见 rsi.md「参数化模板」）
                        退出码：至少一条 verified 才是 0
harness rsi case list                           看草稿与它们的红绿结论
harness rsi case audit                          现有用例靠什么判对错：按「环境观测 / 可执行观测 /
                                                软判据 / 只判没崩」分级，给出硬判据覆盖率
                                                （低于 60% 会说清「剩下多少条在假绿」；
                                                一条硬判据都没有时退出码 1）
harness rsi case promote <名字>                  把 verified 的草稿提升成留出集（分配下一批 phase）
harness rsi propose --from <json>  登记手写 L1 提案（不调模型）
harness rsi accept --from <json>   手写提案也过完整验证门才采纳
harness rsi accept --pending <id>  放行一条**待批**的结构改动（不重跑评测、不需要模型凭据；
                                   beforeHash 与磁盘不符就拒，退出码 1）
```

`rsi --remote <url>` 把轮次打到**服务**上：候选会写进服务读的提示词文件并重载，跑完再还原。
需要配置里写好 `remote` 段（`prompts` 映射 + `allowStaging`），见
[rsi.md](rsi.md#rsi---remote为什么它要先写盘)。

```
harness rsi --remote <url>  远程跑轮次（覆盖配置里的 remote.url）
  --sync-remote         预检发现「harness 资产 / 映射文件 / 服务」三方不一致时，
                        用本地资产覆盖映射文件并重载，随后再复核一次
```

`--remote` 也适用于 `rsi regress`（只读，不需要 `allowStaging`）与 `rsi accept`（要跑同一套门，
所以需要）。`rsi revert` 只改本地：配了 `remote` 的工程会额外提醒「远端还在跑回滚前的版本」，
要同步得显式 `--sync-remote`。

### 跨服务评测（`--remote`）

```bash
HARNESS_REMOTE_TOKEN=<服务端 api key> harness eval --remote http://192.168.31.112:18080 --save
harness eval --remote <url> --agent billing     # 直连某个 agent，不经意图层
```

同一套用例集、同一套断言、同一份报告结构，只是被测对象换成了**服务里那份装配**
（鉴权、租户配额、意图层派单、真模型）。`tokens` / `costUsd` / `model` / `iterations` /
实际承接的 agent 全部只从对方 A2A 响应的 `metadata` 读 —— 读不到就如实未知，不补本地估算。
`routedTo` 因此是服务侧的真值，`routeAccuracy` 在跨服务评测里才有意义。

两条边界：**多轮用例走 `followUps`**（同一 `contextId` 连续发；中途某轮非正常收尾就中止，
不在真实会话里不会出现的上下文上继续作答）；`iterations` 读服务报的值，服务不报就是 0
（报告里能看到这个缺失信号）。

## 读数库（Postgres）

```
harness db status       连库看一眼：schema 版本、读数条数、占用、预算窗口
harness db migrate      只改结构（幂等；容器 entrypoint 会调它）
harness db sync         把 .workspace 里的报告 / 轮次 / 账本**幂等回填**进库
                        （新增 / 更新 / 未变的计数会打出来；没进库的报告会列出原因）
harness db prune        删掉旧读数；不带 --yes 只预览
  --before <时间>       删掉这个时刻之前的读数（`db prune` 必带）
  --yes                 真删（缺省只预览）
```

没有 `db rebuild` / `db diff`：全量重建就是 `db sync`（先迁移再回填，幂等），对账看它的
「未变」计数。表结构与迁移口径见 [`storage.md`](./storage.md)。

## 服务与代码补丁

```
harness serve           HTTP 面：POST /v1/run、GET /health、只读看板 / 与 /api/*、操作台（#/ops）、在线闭环（#/loop、#/loop/:id）
  --port <n>            端口（缺省 8787）
  --host <ip>           监听地址（缺省 127.0.0.1；对外监听需配 server.apiKeyEnv）
  --timeout <ms>        单次 /v1/run 的超时（超时按 504 返回）
harness patch <diff>    验证一个代码补丁（在 git worktree 沙箱里跑验证命令）
  --yes                 验证通过后落盘（代码补丁必须人工确认）
  --verify "npm test"   覆盖配置里的验证命令（code.verify）
  --eval                用评测集当验证门（在沙箱那棵树里跑 harness eval，摘要进 journal）
  --timeout <ms>        验证命令 / 评测的超时（缺省 10 分钟）
  --revert              回滚最近一次代码补丁
```

补丁只接受**增量改**：删除文件、重命名 / 复制、二进制、非 `a/`·`b/` 前缀、C 引号路径
一律在解析期拒绝（`git apply` 缺省 `-p1` 会剥掉任意首段，账本与真实写入路径会分叉）。

两者的细节见 [`operations.md`](./operations.md)。

## 退出码与未知字段

退出码是接口的一部分：

| 码  | 含义                                               |
| --- | -------------------------------------------------- |
| `0` | 正常                                               |
| `1` | 跑了但没达标（断言未过 / 门否决 / 锁不一致 / 回归） |
| `2` | 配置、资产或用法错                                 |

**拼错字段一律退出码 2**：配置顶层与 `endpoint` / `pricing` / `code` 的未知键、eval frontmatter 里的未知 `expect_*`、CLI 的未知 flag、非数字的 `--timeout` 都会被当场拒绝。这不是洁癖 —— 这些错此前都表现为「配了但没生效」，而症状会出现在成本或通过率上，没人会往拼写上想。

预算与迭代上限还必须是正数：`0` 在 agentia 里是「不设上限」。
