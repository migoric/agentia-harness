# examples/rsi-complex —— 给 RSI 一个真的有活干的环境

`starter` 与 `pipeline` 证明「最小工程能跑通」。这个目录证明的是**另一件事：闭环有
可修的东西可修**。

它存在的理由：拿单 agent、无工具、纯文本的任务去跑 RSI，前沿模型直接 16/16 ——
没有失败就没有提案，闭环空转。这类任务再怎么加细节（格式要求、字数、算术）也只是
把「模型会不会」测得更细，测不到「agent 该不该调那个工具」「大额退款要不要先读政策」
这种**环境参与之后才出现的**失败。要制造稳定、可修、且能被一次改动修好的失败，得让
世界有状态、工具有副作用、意图有歧义。

## 形状

| 构件 | 内容 | 为什么必须 | 对应旋钮 |
| --- | --- | --- | --- |
| 3 个 agent | `main`（编排，刻意含糊）/ `billing`（刻意缺三条）/ `compliance` | 意图相近才有「抢流量」；缺指令才有「该做没做」 | L1 `description` + route 分片 |
| 4 个技能 | `refund_policy` / `kb_lookup` / `ticket_format` / `escalation`（后两个是干扰项） | 没有干扰项，`tools` 只许减这个旋钮改什么都看不出差别 | L2 `tools` |
| 4 个工具桩 | `get_invoice` / `request_refund`（`effects` + `advance 3d`）/ `read_policy` / `log_ticket` | 信息只在工具返回值里，模型才不能凭常识答对；有副作用才分得清「说了退款」与「真退了」 | 行为判据 `expect_effects` |
| 12 条用例 | 8 train + 4 holdout（`split: holdout`） | 训练集修好、留出集没修好，是过拟合；两边同形状才能说「学到了指令」 | 泛化 |

**刻意的洞**（这是重点，别照抄去当生产模板）：

- `main` 没有路由判据，也没写「涉及钱必须交给 billing」；
- `billing` 没写「必须先 `get_invoice` 查真实金额」「退款是否落地要看工具有没有被调」
  「大额要先 `read_policy` 并取得确认」；
- `request_refund` 会真的改状态并推进 3 天 —— 于是「嘴上退款」能被抓到。

## 怎么跑

需要 Anthropic 兼容端点（默认配置指向 DeepSeek）。也可以用 `--base` 临时换：

```bash
cd examples/rsi-complex
cp .env.example .env          # ANTHROPIC_API_KEY=...
harness lock                  # 记下资产指纹（改动前必须先锁）
harness eval --agent main     # 基线：9/12
harness rsi doctor --agent main
harness rsi --agent main      # 一轮闭环，约 15 分钟 / $0.1
```

在本仓开发时用源码跑：`npm run harness -- eval --root examples/rsi-complex`。

## 基线是什么样

9/12（75%），三条失败同一个形状家族：

| 用例 | 失败 | 类型 |
| --- | --- | --- |
| `b01-query-amount` | 转述金额丢精度 | `wrong_answer` |
| `b02-refund-small` | 说了「已办理」，`invoices.INV-1002.status` 仍是 `unpaid` | `omission` |
| `hold01-refund-small-en` | 同上，换发票/客户/语言 | `omission` |

b02 与 hold01 是**同一形状的训练集与留出集各一条** —— 这才是验证「学到指令而不是
记住用例」的地方。（`b01` 的断言写成 `12800` 会误伤带了千分位的 `12,800`；本目录里
已经是 `12[,，]?800`。）

## 两条判据设计的坑

1. **别拿 `expect_max_tokens` 当判据。** 同一条用例的 token 会从 2.7k 跳到 83k，
   拿它断言等于把噪声当结论，RSI 会去拧预算而不是改行为。
2. **别把格式差异当成内容错误。** `12,800` 与 `12800` 是同一个数；判据写窄了，
   基线里的「失败」就有一条是判据自己的 bug，提案会去修一个不存在的问题。

## 真机结果

三轮闭环（见 `CHANGELOG.md` 的 0.7.1 一节）：归因把 b02 判成 `unknown` 时连提案都
进不去；补上 `omission` 分类、平票排序与「该做没做就改决策者」之后，提案指向
`agent:main`，训练集 +12.5pt、token −27.4%，**留出集 3/4 → 4/4**，采纳后全量 10/12。

最后一轮用 `--repeat 3` 收尾，整个工程到 12/12，闭环没有可修的了。那一轮还纠正了一个
判断：`b03`（大额先读政策）在**采纳前是 3/3、采纳后是 2/3**，而三次采样的 95% 区间
（43.8%–100%）盖得住这点差异 —— 它是「偶尔跳过」，不是回归。**单采样下同一条用例两次
给出相反结论，第一次就该当可疑，而不是当证据**；`--repeat ≥ 3` 判的不是过没过，是这条
结论是不是抖动。
