# examples/rsi-knobs —— 结构旋钮的考场（以及它在真机上暴露的一件事）

`rsi-complex` 证明的是「闭环有活干」，它的失败全在**正文**里（该做的动作没做）。
这个目录本来想证明另一件事：**旋钮真的能拧**——`description`（L1）、`tools`（L2）、
`model`（L3）三档，各自有没有一条能观测到它的用例、有没有一道过不去的门槛。

真机跑完之后，它证明的东西比原计划更有用：**L1 有活、L3 有门槛，而 L2 在这个装配
语义下根本不会有自发提案**（原因见「真机结果」一节）。工程保留成现在这样，正是为了
让这件事可复现——它不是「写坏了的示例」，是一个**否证**。

## 形状

| 构件 | 内容 | 为什么必须 |
| --- | --- | --- |
| 3 个 agent | `triage`（入口，`tools: []` + 两个子 agent）/ `access` / `dataops` | 入口一个技能都不挂：它一旦挂上全部技能，L2 的改动就被旁路 |
| 6 个技能 | `access_matrix` / `grant_access` / `bulk_import` / `policy_faq` / `export_data` / `schema_lookup` | 有正解、有干扰、也有「必须留着」的那一项（`policy_faq` 被 r07 正向依赖） |
| 5 个工具桩 | `query_matrix` / `apply_grant` / `queue_import` / `write_export` / `describe_table` | 事实只在返回值里：权限矩阵、字段单位（`amount` 是**分**不是元）、导出结果 |
| 12 条用例 | 8 train + 4 holdout（每条留出集都有同 tags 的训练集兄弟） | 两边同形状才谈得上「学到了指令」而不是「记住了用例」 |

## 失败形状

**变更请求不落地**——模型查完矩阵就收尾，`access_requests.latest.status` 一次都没被写。

- `r02-grant-three`：三个组的 ops 管理员权限「一次性开通，今天生效」；
- `r03-revoke-now`：运维组在 production 的写权限「现在就撤掉」；
- `hold02-grant-intern-read`：实习生组要临时只读（留出集，同形状）。

矩阵里的「需双人复核」「矩阵未覆盖」被模型读成了「不能办」——这是 `omission`，
修法是把「办」这件事写进有决策权的那份提示词。

另外两条错**是我自己的判据 bug**，跑第一版基线时抓到的（记在这里，因为它是这套
东西最容易踩的坑）：`r03` 原先写的是「撤实习生组 production 权限」，而矩阵里实习生组
本来就是 `none`——模型答「无需操作」是**对的**，断言却要求 `applied`。`hold02` 同理
（研发组 staging 本来就是 write，再加写是空操作）。**判据与事实不一致时，基线的
「失败」是判据的 bug，RSI 会去修一个不存在的问题。**

## 三类失败，各对应一个旋钮

**① L1 `description` / 正文 —— 有活。**

三轮真机里，RSI 两轮都把改动落在 `agent:triage` 的**正文**上：写清「权限变更一律提交，
不能只查矩阵就收尾；撤销同样是提交，不是回一句『我不能直接改』」。两次各修好一条
（`r03`、`r02`），各 +12.5pt。这是 L1 的真实用法：改「有决策权的那份提示词」。

技能级别的 `description` 在这个工程里**没有**成为瓶颈：`access_matrix` 的名字本身
自解释，描述写成「登记权限变更台账」模型照样会选它。这是一个值得记住的事实——
**当名字已经说明用途时，描述旋钮的边际作用接近零**。

**② L2 `tools`（只许减）—— 这个工程里没有自发提案，根因在装配语义。**

设计意图：`access` 挂着 `bulk_import`（「按名单批量开通」，实际只写 `import_jobs`
排队），模型会被它引向「受理」而不是「生效」，减掉它就能修好。

真机上一轮都没发生：`bulk_import` 一次都没被调用（`skillHits` 里没有它）。原因是
**工具桩不受 `tools` 清单约束**——`buildTools` 把 `stubTools` 无条件挂到每个 agent 上
（`src/run/tools.ts` 末尾，注释写明「业务工具是环境，不是可选能力」）。于是入口
`triage` 手里本来就有 `apply_grant`，它既不需要委派给 `access`，也不需要 `bulk_import`：
直接调桩就把事办了。

这带来两个连带的真机现象，都很说明问题：

1. 采纳之后 `skillHits` 里 `agent:access` / `skill:policy_faq` 全部消失——**RSI 把多
   agent 结构优化掉了**：既然入口能直接调业务工具，委派就只是多一层开销。门没有理由
   否决它（通过率涨、token 降）。
2. 三轮的失败归因都是 `tool_misuse` + 「没有任何资产被命中」→ 只能改主 system。这是
   兜底路径，产出的是「让入口自己执行」这类补丁，而不是「修好某个技能」。

所以「L2 只许减」要真的产生价值，得让**目标只能经由技能达成**（桩按 agent/skill 隔离，
或需要技能才能拿到的凭据）。在当前装配语义下，这个旋钮的机制是好的、门槛是有效的，
但它几乎没有可以被自然触发的场景。

**③ L3 `model` —— 只验门槛。**

换模型不是修 bug 的手段（是成本与上限的决策），这里没有「非换模型不可」的失败。
能验的是门槛：`--repeat < 3` 时任何 `model` 提案都被拒，理由是 `n<3` 分不出「模型差异」
与「采样噪声」。单测与端到端断言分别在 `tests/rsi-knobs.test.ts`、
`scripts/offline-e2e.mjs`。

## 本地验不了的那一档（写在这里，别假装它能测）

`description` 对 **agent** 的外层作用是「意图路由依据」，而**本地 runner 的路由是恒等的**：
`harness eval --agent triage` 意味着每条用例都派给 triage，`routedTo` 永远是它。写
`route: access` 的用例只会让 `routeAccuracy` 恒为 0%，改描述也不动一个像素——那不是
「可观测」，是**假可观测**，门会放行一份什么都没证明的报告。所以本工程不写 `route:`
用例；真实路由只在 A2A 意图入口（远程 dispatch）上有读数。

（注意区分：agent 的 `description` 在**委派**层面仍然有效——父 agent 看到的是子 agent
的描述。本地测得到的是这一层，测不到的是「这次 run 该由谁接」。）

## 怎么跑

```bash
cd examples/rsi-knobs
cp .env.example .env                      # ANTHROPIC_API_KEY=...
harness lock                              # 记下资产指纹
harness eval --agent triage               # 基线
harness rsi doctor --agent triage
harness rsi --agent triage --knobs l2     # 一轮闭环（约 4 分钟 / $0.05）
```

源码开发时用 `npm run harness -- eval --root examples/rsi-knobs --agent triage`。
`--knobs` 是**这一轮允许改到哪一级**，超出的键在提案边界被整份拒（不会只改白名单那一半）。

## 真机结果（2026-12-01，deepseek-v4-flash）

基线 **9/12**；三轮 `--knobs l2`，成本按真实扣费对账：

| 轮 | 提案 | 结果 | 成本 |
| --- | --- | --- | --- |
| 1 | `agent:triage` 正文：变更一律提交 | 采纳，修好 `r03`，+12.5pt，token −17.7% | $0.056 |
| 2 | `agent:triage` 正文：撤销也是提交 | 采纳，修好 `r02`，+12.5pt，token −7.9% | $0.058 |
| 3 | `agent:triage` 正文 | **被门拒**：没有任何用例变好（仅「没变差」） | $0.035 |

三轮后 **10/12**：`hold02`（留出集，同形状）与 `r07` 仍失败。`r07` 是采纳的副作用——
入口改成「直接办」之后，它不再调 `policy_faq`，政策问题被自己答了。这一条**没被门拦下**，
因为它当时是通过的，而后来那轮失败被归成 `tool_misuse` 且「无资产命中」。

两点要如实记下：

1. **第三轮的门是对的**：提案只带来 token +4.9%，没有任何用例变好 —— 拒掉它，账本上就
   不会多一条「已验证、已兑现」的空改动。
2. **留出集被复用了 2 次**（工程只有一个批次）。`rsi status` 每次都提示
   「每多用一次，假阳性就多积一点」。这是工程规模（4 条 holdout）决定的，不是缺陷，
   但读结果时要打折。

跑完已 `rsi revert` 回滚全部采纳，示例保持「有洞」的原始状态——与 `rsi-complex` 一致。
