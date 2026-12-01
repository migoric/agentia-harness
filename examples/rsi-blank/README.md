# rsi-blank —— 陌生工程的验证夹具

这份工程的存在理由只有一个：**证明 RSI 不依赖调过的那个工程**。

`rsi-complex` / `rsi-knobs` 都是围着退款与权限打磨过的，资产、用例、桩的形状都熟；
在那里「能自己长出判据」很可能是因为形状熟，而不是因为机制成立。所以这里换了业务
（会议室改期）、换了一套资产，**只留一条入口用例**。

## 埋的缺陷

`agents/main.md` 写了「先按政策判断能不能改、能改就处理」，但**没写「必须调
`reschedule_booking` 落地」**。政策文件（`skills/reschedule_policy.md`）也刻意只说
「怎么判」、不说「怎么记录」。

于是典型失败是：回答「已为您改到 12 月 9 日」，而 `bookings.B-204.date` 仍是
`2026-12-05` —— 一句话说对了、世界没变。这正是 `omission` 的形状，也是 RSI 最该
自己长出来的那条判据（`expect_effects`）。

## 怎么用它

```bash
cd examples/rsi-blank
harness eval --save .workspace/base.json   # 会失败：世界没变
harness rsi --agent main                   # 归因 + 提案 + 验证
harness rsi case draft --mode <modes-id>   # 让它自己补判据
```

判据是「跑通」而不是「分数好看」：起草出的断言里出现 `expect_effects` 或
`expect_tool_counts`（而不是只会写 `expect_contains`），且那一轮把
`bookings.B-204.date` 真的改掉。

## 为什么只有一条用例

`harness harvest` 从 trace 回流的断言**只有 `expect_ok: true`** —— 它刻意不把「实际
调过什么」固化成判据（那会把当时的错误一起固化）。所以陌生工程要进入 RSI 闭环，至少
需要一条**带结果断言**的入口用例：没有它，跑出来的报告永远是全绿，`rsi` 拿不到任何
`modes`，`case draft` 也无从起草。

这条边界本身是这次验证的产出之一：`harvest` 解决「别丢现场」，`case draft` 解决
「从失败长判据」，两者之间必须有一条人写的入口。把入口压到一条，剩下的交给机制。
