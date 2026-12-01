# rsi-relay —— 委派形状的陌生工程

`rsi-blank` 是「单 agent + 一个技能」；这里是**第二形状**：一个接单员把请求转给两个子
agent。加它的理由和当初加 `rsi-blank` 一样 —— 熟夹具（`rsi-complex` / `rsi-knobs`）的
资产、用例、桩都打磨过，在它们那里跑得通不能证明机制成立，只能证明形状熟。

## 形状

| 角色 | 资产 | 工具 |
|---|---|---|
| `triage`（主） | `agents/triage.md` | 无业务工具，只能转人 |
| `billing`（子） | `agents/billing.md` | `refund_policy`（技能）+ `issue_refund` |
| `tech`（子） | `agents/tech.md` | `assign_device` |

两条用例：

| 用例 | route | 期望 |
|---|---|---|
| `relay01-refund` | `billing` | `refunds.R-31.status` 变 `approved` |
| `relay02-device` | `tech` | `devices.D-9.owner` 变 `张伟` |

缺陷埋在**两处**，都不是「提示词写得不好」而是「职责没划清」：

1. `triage` 写着「其他请求：先自己给同事一个答案，别急着转人」→ 退款请求没人接；
2. `refund_policy` 结尾「政策只回答能不能退，不负责落账」→ 子 agent 读成「我不该调工具」，
   于是委派过去了也空手。

## 怎么跑

```bash
cp .env.example .env        # 填 key；key 名在 harness.config.json 的 endpoint 里声明
harness lock                # 三个 agent 的工程，锁一次省得每次报「必须指定 --agent」
harness eval --agent triage --save .workspace/base.json --keep-traces --repeat 3
harness rsi --agent triage --repeat 3
harness rsi --agent triage case draft --mode <modes-id> --repeat 3
```

`--agent triage` 是必须的：工程里有三个 agent，`runSuite` 不会替你挑。

## 实测读数（2026-12-02，deepseek-v4-flash）

基线 `1/2`（`relay02` 3/3 过，`relay01` 0/3）。

一轮 RSI（$0.0352）：

| 环节 | 结果 |
|---|---|
| 归因 | `omission`（`外部状态没改:status`），候选表按「该做没做」把 `agent:triage` 提到最前 |
| 首选提案 | 改 `agent:triage` 加退款分工 → **BLOCK**（通过率没变，token +16.9%） |
| 换目标 | 改 `skill:refund_policy` 写明「必须调 `issue_refund` 落账」→ **PASS**（+16.7pt，token −11.3%） |
| 采纳 | 是。但 `relay01` 只到 **1/3** —— 修复本身不稳 |

`case draft` 在同一轮上（$0.008）：

```
✓ relay01-refund  verified 红 0/3 绿 3/3
  红绿双跑成立（红 3/3 失败 → 绿 3/3 全过）
  + expect_tools: issue_refund
  + expect_tool_args: issue_refund:R-31
  + expect_effects: refunds.R-31.status=approved
```

同一份机制回到 `rsi-blank`（修复不稳的那个现场）：

```
✗ blank01-reschedule  rejected 红 2/3 绿 2/3
  修复不稳：绿跑 2/3，1 次回到修复前的行为 —— 先重跑确认，别先改断言（…（1/3 次））
```

差别就在这一行：旧口径只会说「修复后仍然失败 —— 断言写过头了，或者这次修复没有真的解决它」，
人得自己去翻 sidecar；现在直接说「修复不稳，先重跑」。

## 这个夹具压出来的两个真缺陷（都已修）

1. **`wrong_target` 用错了字段**。判据读 `routedTo !== expectRoute`，而 `routedTo` 记的是
   **最终作答者** —— 委派工程里它恒等于主 agent。后果：每一次**成功**的委派都被写成「派错人」。
   现在读 `subagents`（实际被派到的那几个）。`tests/run/delegation.test.ts` 钉住了这条。
2. **`rsi case draft` 不通传 `--agent`**。三个 agent 的工程里整个子命令不可用 —— `runSuite`
   拒绝「多 agent 未指定」，而 draft 没把选中的 agent 带下去。现在带下去了，且「不带就明确
   拒绝」也进了单测。
