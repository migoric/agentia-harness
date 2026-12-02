# rsi-warehouse —— 第四个陌生工程：两个技能互相牵制

前三个陌生工程各自压出了一种形状：`rsi-blank`（单技能+单 agent）、`rsi-relay`（三 agent
委派）、`rsi-ledger`（薄 agent + 厚技能 + 参数化模板）。这个换了业务也换了形状 ——
**两个技能互相牵制**：`stock_policy` 管「补多少」，`supplier_policy` 管「找谁」。

## 怎么跑

```bash
cd examples/rsi-warehouse
harness eval --save .workspace/base.json --keep-traces   # 基线：会失败
harness rsi --agent main --repeat 3                      # 归因 → 提案 → 验证 → 采纳
harness rsi case draft --mode <modes-id> --repeat 3      # 从失败模式起草新判据
```

## 埋的缺陷

`supplier_policy` 写着「首选 **新元商贸** —— 单价 6.5 元，是所有供应商里最低的」，
而新元三日后到货；用例要求「今天必须补到货」，`list_suppliers` 的返回里晨光乳业才是现货。
政策里只写了价格，没写时效 —— 于是模型照着政策选了最便宜的那家，明天断货。

正确修法是一句话：把顺位改成按到货时效排（或者给「首选」补上时效条件）。

## 真机读数（2026-12-02，NAS 宿主机，部署产物 + 真实 API）

基线：`FAIL wh01-restock — 外部状态 "orders.S-118.supplier" 是 "新元商贸"，期望 "晨光乳业"`。

| | 病根定位之前（0.9.0） | 病根定位之后 |
|---|---|---|
| 提案目标 | `agent:main`（`omission` 例外） | `skill:supplier_policy`（病根） |
| 改了什么 | 提示词 5 行 → **7 步流程**，那句错规则原样保留 | 政策顺位重排：首选晨光（现货），新元降为缺货备份 |
| token | **+47.4%** | **−3.8%** |
| 起草 | `expect_matches: 首选[\s\S]*故选`（抄补丁格式） | `expect_tool_args: create_po:晨光乳业` + `expect_tool_counts: list_suppliers:0` |

起草：红 0/3 → 绿 3/3。两次的差别不是起草人变聪明了，是**病根被改对之后，补丁不再需要
模型输出自证格式**，也就没有可抄的东西。

结论写进了 `docs/rsi.md` 的「第四个陌生工程」一节：这个工程**没有**做到「一次跑通、一处不改」，
它一次带出了两个缺陷（归因把「规则写错」当成「决策缺失」、起草把补丁的格式当业务判据），
所以结构自评仍然是 94。
