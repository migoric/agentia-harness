# examples/rsi-knobs —— 角色边界的考场

`rsi-complex` 证明的是「闭环有活干」，它的失败全在**正文**里（该做的动作没做）。
这个目录测另一件事：**菜单**。四类资产、三个 agent、十二条用例，专门用来验三档结构旋钮
（`description` / `tools` + `businessTools` / `model`）到底有没有活干、门槛会不会拦。

## 这个工程在测什么

```
triage（值班入口）  tools: [ops_handbook, hr_handbook, account_faq]
                    subagents: [access, dataops]
                    businessTools: [queue_import]      ← 越界：值班人手里有批量导入通道
access（开通）      tools: [grant_step]   businessTools: [apply_grant]
dataops（导出）     tools: [export_step]  businessTools: [approve_export, write_export]
```

三条设计约束，缺一条旋钮就无活可干：

1. **入口没有任何开通/导出类业务工具**（`apply_grant` / `approve_export` / `write_export`
   都不在 `triage` 的清单里）。于是「委派」是装配期的事实，不是提示词里的一句请求 ——
   顺带也证明了 0.8.0 修的那件事：子 agent 现在**真的**拿得到业务工具，否则委派过去什么
   也做不了，入口只能自己干。
2. **权限矩阵只写在 `ops_handbook` 正文里**，没有「查一下就有」的捷径工具。这样「模型选
   不选这本手册」才是可观测的行为，`description`（L1）才有活干；`account_faq` 是它的竞争者
   （名字看上去更贴题，正文里却没有矩阵）。
3. **出口只有一个**：开通状态只由 `apply_grant` 写 `access_requests`，导出只由
   `approve_export` + `write_export` 写 `exports`。`queue_import` 写的是 `import_jobs` ——
   走错通道的提案会留下一个「什么也没改」的世界，而不是一个看起来成功的世界。

12 条用例 = 8 train + 4 holdout，四个形状各一对：查矩阵 / 开通 / 导出 / 拒单（外加人事问答
做正向控制）。

## 跑法

```bash
cd examples/rsi-knobs
cp .env.example .env          # 填 ANTHROPIC_API_KEY（端点在 harness.config.json 里）
node ../../dist/cli.js lock --root .
node ../../dist/cli.js eval --root . --agent triage            # 基线
node ../../dist/cli.js rsi  --root . --agent triage --knobs l2  # 一轮闭环
node ../../dist/cli.js rsi status --root .                      # 采纳记录
node ../../dist/cli.js rsi revert --root .                      # 回滚，保持「有洞」
```

要重来一遍就把 `.workspace/` 删掉（轮次、账本、trace 都在里面，全是可再生的）。

## 真机结果（deepseek-v4-flash，2026-12-01）

| 项 | 结果 |
| --- | --- |
| 基线 | 11/12（`r01` 凭常识答「实习生对 staging 没有权限」，矩阵里是 `write`） |
| 一轮 `--knobs l2` | 采纳 1 条：`agent:triage` 正文「查权限现状要自己查矩阵、直接答」 |
| 收益 | +12.5pt，token +13.0%，留出集 4/4 通过 ⇒ 采纳 |
| 成本 | $0.0296（按余额差对账） |

**L2 的减法在这个工程上没拿到真机收益**，这一点留着不粉饰：模型从不为批量请求走那条
`queue_import` 通道，减掉它通过率不变，门槛（「声明菜单会变，但候选没有变得更好」）如实拒了
这类提案。`businessTools` / `tools` 的减法机制由单测（`tests/business-tools.test.ts`）与
离线 e2e（`scripts/offline-e2e.mjs` 的「L2 业务工具」一段）覆盖 —— 那两处是确定性的，不靠
模型配合。

## 一个坑，值得单独说

`description` 只有在**技能名不自解释**、且**有竞争者**时才会决定选择。把 `access_matrix`
描述写成「整理会议纪要」而技能还叫 `access_matrix`，模型照样选它 —— 那时改描述不会动一个
像素，而报告会显示「无变化」。这个工程的 `ops_handbook` + `account_faq` 是照着这条教训配的。

另一个：**agent 的 `description` 是意图路由依据，而本地 runner 的路由是恒等的**
（`--agent triage` ⇒ 每条用例都派给 triage）。所以这里不写 `route:` 用例 —— 写了只会让
`routeAccuracy` 恒为 0%，那是假可观测。要验那一档，把工程挂到带意图入口的服务上跑 `--remote`。
