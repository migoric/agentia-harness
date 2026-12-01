# 资产：Markdown、能力清单与锁

harness 的资产只有三类 Markdown 文件。**正文就是提示词，frontmatter 就是契约** —— 这条约束是 RSI 能工作的前提：改动必须是文本级的，才能被机器生成、被 diff 审阅、被逐字回滚。

## 目录约定

```
agents/*.md          主 agent 的 system（正文）+ frontmatter（description/tools/model）
skills/*.md          技能：正文 = 子循环 system；description = 模型看到的工具描述
tools/*.json         工具桩：业务工具替身（入参 schema + 返回值模板 + 副作用）
evals/*.md           评测用例：frontmatter 是断言，正文是任务
harness.config.json  可选：目录、模型、端点（endpoint）、价格表（pricing）、L2 验证命令
harness.lock.json    资产版本锁（提交进 git）
.workspace/          运行时产物：traces.jsonl、rsi/journal.jsonl、sandbox/（不提交）
examples/starter/    一个接 DeepSeek 端点的完整工程（可直接跑）
```

`tools/` 是唯一不是 Markdown 的资产：桩没有「正文」要写（价值全在结构里），而 md 的
frontmatter 那个刻意做小的 YAML 子集装不下嵌套的入参 schema。它进资产指纹，但不进
`harness.lock.json` 的版本锁 —— 桩不是会被 RSI 改写的东西。

## 工具桩 `tools/*.json`

一个桩 = 模型看得见的**入参 schema** + 从世界读的**返回值模板** + 写世界的**副作用**。
三者缺一，桩就退化成「一个假工具」：缺 schema 模型会编参数，缺返回值多步流程测不出来，
缺副作用只能断言「它说要退款了」而不能断言「订单真的退了」。完整语义（`{{args.x}}` /
`{{world.path}}` 插值、`input` 简写、先写后读的顺序）见 [`evals.md`](./evals.md#工具桩-toolsjson)。

```json
{
  "name": "request_refund",
  "description": "受理退款；资金 3 天后到账",
  "input": { "orderId": "string" },
  "returns": "退款已受理，预计 {{clock.now}} 到账",
  "effects": [
    { "set": "orders.{{args.orderId}}.status", "to": "pending" },
    { "advance": "3d" }
  ],
  "latency_ms": 200
}
```

`effects` 的两种形态语义不同，不要混在一条里（先写还是先推没有确定语义，加载期拒绝）：

- `{ "set": 路径, "to": 值 }` —— 状态变化。路径与值都可插值。
- `{ "advance": "3d" }` —— 时间流逝，写进 `clock.now`。单位 `ms/s/m/h/d/w`，必须整数
  （浮点乘出来带毫秒噪声，而断言是逐字符比对的），负数往回退。**时间为什么要单独一条**：
  算「三天后」需要读当前时刻再格式化，而副作用模板只做字符串插值；让桩写死一个绝对时间，
  用例就没法从别的起点算起。

`latency_ms`（缺省 0，上限 5000）让工具真的慢一点。存在的理由是 `expect_max_duration_ms`
判 SLA，而没有一个真会慢的工具，超时路径（模型会不会重试、会不会胡编「处理中」）就从来没
被测到过。**要构造等待请用 `advance`** —— 那个不烧真实时间。

世界里的时钟是可断言的普通路径：`expect_effects: [clock.now=2026-01-04T00:00:00.000Z]`。
缺省固定 `2026-01-01T00:00:00.000Z`，不跟真实时间走（否则同一条用例两次跑的是两个世界）。

## 技能与 agent 文件

```md
---

name: repo-triage
version: 2
description: 读一个 issue，判断优先级并给出负责人建议
maxIterations: 6
tools: [search_issue] # 可选：本技能内部可调的其他技能
---

你是仓库分诊员。读入 issue 描述后：

1. 先判断类型（bug / feature / question），不同类型用不同判据；
2. 再判优先级：影响面 × 可复现性，不要只看「紧急」字样；
3. 输出固定三段：类型、优先级、理由。
```

装配时：`description` 进模型可见的工具列表，正文成为该技能一次子运行的 system。**技能看不到主 agent 的对话历史** —— 这是刻意的：上下文隔离让技能行为可独立评测，而「可独立评测」是 RSI 能验证改动的唯一前提。

## 能力清单的语义

`tools` 与 `subagents` 决定一个 agent 能看到哪些**技能**，规则只有一条：**未声明 = 全部技能，声明了 = 精确清单**（`tools: []` 表示一个都不挂）。

业务工具（`tools/*.json` 的桩）走另一份清单 `businessTools`，语义相同但**不继承**：

```md
---
name: triage
description: 支持台值班
tools: [ops_handbook, account_faq]
subagents: [access]              # 开通类请求只能委派
businessTools: []                # 值班人一个业务工具都没有（纯查询/转派）
---
```

```md
---
name: access
description: 处理权限变更
tools: [grant_step]
businessTools: [apply_grant]     # 只有这个角色能真的开通
---
```

为什么分两个字段：`tools` 回答「能委派给谁」（组织结构），`businessTools` 回答「能调哪些业务动作」（权限体系）。合成一个字段等于要求改权限的人去审组织结构。**未声明 = 全部桩**是刻意的缺省：安静地少挂一个业务工具，症状是模型说「我没有这个能力」，而那句话在报告里长得像「模型不行」。

**两条规则组合起来有一个必须知道的后果**：`businessTools` 不继承，而「未声明 = 全部」是
按**每一层各自**算的。于是父级收得越紧、未声明的子级越宽：

```md
# agents/triage.md —— 入口只有 1 个业务工具
businessTools: [queue_import]
subagents: [access]

# agents/access.md —— 一个字都没写 ⇒ 拿到【全部】业务工具
```

边界只在**每一层都声明**时才成立。加载期会为这个组合打印一条警告（`harness eval` /
`rsi` 都看得见），但它不会拒载 —— 「子级本来就该拿全部」是合法配置。要收窄子级，
就在子 agent 自己的 frontmatter 里也写一行。

### 待拍：子级未声明时，继承父级还是拿全部

现状是「拿全部」，而且**不是 bug**：0.8.1 只是把那半个静默去掉（加了警告），语义一个
字节没动。但它值得单独拍一次，因为它是一个**语义反转**，两种选择各有明确的代价：

| 选择 | 好处 | 代价 |
| --- | --- | --- |
| **未声明 = 全部**（现状） | 缺省安全：漏写不会让能力凭空消失，症状是「多给了」而不是「悄悄做不到」。老工程不用改。 | 父级收窄之后子级更宽（上图那个组合），边界看起来像配置错了 —— 实际上只是每一层各自算了「全部」。安全审计会把它读成提权。 |
| **未声明 = 继承父级** | 与最小权限一致：父级收窄，整棵子树跟着收窄。审计时「谁能调什么」只需要看入口那一行。 | 语义反转：任何依赖「子 agent 拿全量」的工程在升级后会**静默少能力**，症状正是本项目最怕的那种（模型说「我没有这个能力」，报告里像「模型不行」）。必须发 minor 并在 CHANGELOG 顶部写死，还要给一条迁移提示。 |

倾向于后者，但不在 0.9.0 之前动：它排在 RSI 的三条主线之后，而且需要一次单独的
「老工程会怎样」的盘点（`examples/` 里至少有两处依赖现状）。在那之前，**每一层都显式写
一行**是唯一正确的做法 —— 这条不需要等决策。

`tools` 里的名字必须在加载期解析出来：**不存在的名字直接拒载**（装配期对 agent 的
`tools` 是静默过滤，写错的症状是「模型看不见这个能力」，报告里只表现成「模型不会用」）；
**已退役的技能**不拒载（消融采纳后 `tools` 里留着它是既有语义），但会警告，而且
「减掉它」这类 L2 提案会在跑之前被拒 —— 它本来就不在工具表里。把**工具桩**的名字写进
`tools` 是另一回事：桩挂在 `businessTools` 下，那一行不生效但能力仍在，只警告。

```md
---

name: lead
description: 主编排 —— 拆任务、分派、汇总
tools: [search_issue] # 只挂这一个技能
subagents: [reviewer] # 把 reviewer 变成可委派的工具
---
```

子 agent 是**完整独立循环**：自己的 system、自己的工具、自己的模型，主 agent 的对话历史它看不见，只交回最终文本。委派在 trace 里是带 `subagent` 属性与 `agentia.handoff.from/to` 的 capability span，所以「谁把活交给了谁」是一等事实，不用靠命名反推。

委派成环（A→B→A）在**装配期**就报错并指名路径 —— 留到运行期会一直跑到预算耗尽，而那一刻的 trace 里只有几十层同名 span。

## 版本锁

`harness.lock.json` 记下每个资产的内容指纹，提交进 git。`harness lock` 按当前资产重写，`harness lock --check` 校验一致（CI 用，不一致退出码 1）。

它的用途是挡住「改了提示词、忘了锁」这类静默漂移：没有锁，线上跑的到底是哪版提示词只能靠猜。

## 拼错字段会被当场拒绝

eval frontmatter 里的未知 `expect_*`、配置里的未知键，一律退出码 2 —— 详见 [`cli.md`](./cli.md#退出码与未知字段)。
