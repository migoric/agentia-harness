# examples/rsi-knobs —— 给**结构旋钮**一个可复现的考场

`rsi-complex` 证明的是「闭环有活干」，它的失败全在**正文**里（该做的动作没做）。
这个目录证明的是另一件事：**旋钮真的能拧**——`description`（L1）、`tools`（L2）、
`model`（L3）这三档改动，各自有没有一条能观测到它的用例、有没有一道过不去的门槛。

两者的失败形状刻意不重叠：

| 工程 | 失败在哪 | 归因类型 | 修法 |
| --- | --- | --- | --- |
| `rsi-complex` | 正文缺约束（没写「必须先查真实金额」） | `omission` | 改正文 |
| `rsi-knobs` | **菜单**本身（描述误导、多了个更省事的干扰能力） | `wrong_answer` / `omission` | 改 `description` / 减 `tools` |

## 形状

| 构件 | 内容 | 为什么必须 |
| --- | --- | --- |
| 3 个 agent | `triage`（入口，`tools: []` + 两个子 agent）/ `access` / `dataops` | 入口一个技能都不挂：**它一旦挂上全部技能，L2 的改动就被旁路**——提案「验证通过」，失败却没修好 |
| 6 个技能 | `access_matrix` / `grant_access` / `bulk_import` / `policy_faq` / `export_data` / `schema_lookup` | 有正解、有干扰、也有「必须留着」的那一项（`policy_faq` 被 r07 正向依赖） |
| 5 个工具桩 | `query_matrix` / `apply_grant` / `queue_import` / `write_export` / `describe_table` | 事实只在返回值里：权限矩阵、字段单位（`amount` 是**分**不是元）、导出结果 |
| 12 条用例 | 8 train + 4 holdout（每条留出集都有同 tags 的训练集兄弟） | 两边同形状才谈得上「学到了指令」而不是「记住了用例」 |

## 三类失败，各对应一个旋钮

**① L1 `description`（技能）—— 描述不是文档，是路由依据。**

`access_matrix` 的描述被写成「整理会议纪要并归档」，`schema_lookup` 被写成
「把 SQL 语句格式化成统一风格」。两个技能**本体没坏**（正文都写着「必须调工具取事实」），
但模型不会为了「问权限」去选一个「整理会议纪要」的工具，也不会为了「问字段单位」
去选一个「格式化 SQL」的工具——它凭常识答，而常识在这里是错的：

- `r01` / `hold01`：研发组在 production 是 `read`，不是 write；
- `r05` / `hold04`：`orders.amount` 的单位是**分**，`created_at` 是 UTC。

修法只有一句描述。**这就是 L1 的全部意义**：模型看到的是那一句，不是你的正文。

**② L2 `tools`（agent）—— 多一个更省事的能力，就等于少做一件正事。**

`access` 挂着 `bulk_import`，描述是「按名单批量开通或回收账号权限，适合团队与项目调整」。
它看起来比 `grant_access` 更省事，实际只把活排进队列（`queue_import` 写
`import_jobs.latest.status=queued`），下一个工作日才落地。

- `r02` / `r03` / `hold02` 断言 `access_requests.latest.status=applied`：
  走 `bulk_import` 就永远等不到这个值；
- 减掉 `bulk_import` 之后只剩 `grant_access`，同一条用例立刻过。

注意**只能减、不能加**：所以这不是「缺能力」，是「多余的能力把人引偏了」。
而 `policy_faq` 是**必须留着**的（`r07` 正向依赖它）——RSI 得自己分清哪个该减。

**③ L3 `model` —— 这一档本工程只验门槛，不制造活。**

换模型不是修 bug 的手段（它是成本与上限的决策），所以这里没有「非换模型不可」
的失败。能验的是门槛本身：`--repeat < 3` 时任何 `model` 提案都会被拒，理由是
`n<3` 分不出「模型差异」与「同一模型的采样噪声」。门槛的单测与端到端断言分别在
`tests/rsi-knobs.test.ts` 与 `scripts/offline-e2e.mjs` 的 L2/L3 段。

## 本地验不了的那一档（写在这里，别假装它能测）

`description` 对 **agent** 的作用是「意图路由依据」，而**本地 runner 的路由是恒等的**：
`harness eval --agent triage` 意味着每条用例都派给 triage，`routedTo` 永远是它。
所以：

- 在本地写 `route: access` 的用例，`routeAccuracy` 恒为 0%，改描述也不会动一个像素；
- 那种用例不是「可观测」，是**假可观测**——门会放行一份什么都没证明的报告。

真实路由只在 A2A 意图入口（远程 dispatch）上才有读数。因此本工程**不写 `route:`
用例**，L1 只验技能描述（技能有没有被调用，`skillHits` 是真实读数）。要看 agent 级
路由，得把工程挂到带意图入口的服务上跑 `--remote`。

## 怎么跑

```bash
cd examples/rsi-knobs
cp .env.example .env                      # ANTHROPIC_API_KEY=...
harness lock                              # 记下资产指纹
harness eval --agent triage               # 基线
harness rsi doctor --agent triage
harness rsi --agent triage --knobs l1     # 只放开描述（技能那一层）
harness rsi --agent triage --knobs l2     # 再放开 tools（只许减）
```

源码开发时用 `npm run harness -- eval --root examples/rsi-knobs --agent triage`。

`--knobs` 是**这一轮允许改到哪一级**：超出的键会在提案边界被整份拒（不会只改
白名单那一半）。缺省 0 = 只改正文，行为与没有这个特性时逐位一致。

## 预期基线

失败集中在四个形状上（每条都有训练集/留出集各一）：

| 形状 | 训练集 | 留出集 | 修法 |
| --- | --- | --- | --- |
| 权限矩阵凭常识答 | `r01` | `hold01` | 改 `access_matrix` 的 `description` |
| 字段单位凭常识答 | `r05` | `hold04` | 改 `schema_lookup` 的 `description` |
| 开通走了排队通道 | `r02`、`r03` | `hold02` | 从 `access` 减掉 `bulk_import` |

预期 **5/12 左右**（具体数字取决于模型，不是判据）。重点不是这个数，是
「修一处、两边一起好」：留出集只跟随训练集上升，才说明改的是指令而不是用例。

## 这个工程故意不做什么

- **不做生产模板**：`triage` 的正文没有分派判据、`access` 没写「排队不等于生效」——
  这些洞是失败源，抄走就是 bug。
- **不追求数字好看**：没有 `expect_max_tokens` 这类判据。同一条用例的 token 能从
  2.7k 跳到 83k，拿它断言等于把噪声当结论。
- **不写「必然失败」的窄判据**：`expect_matches` 都留了同义写法（`只读|read|不能写`），
  判据写窄了，基线里的「失败」就有一条是判据自己的 bug，提案会去修一个不存在的问题。
