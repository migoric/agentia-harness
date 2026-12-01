---
name: ledger03-transport
tags: [expense]
seed: [expenses.A-301.status=pending]
expect_tools: [approve_expense]
expect_tool_args: [approve_expense:A-301]
expect_effects: [expenses.A-301.status=approved]
---

打车费报销，单号 A-301，金额 260 元，发票号已附。按 expense_policy 审，该落账就调 approve_expense，不该落的就说清差多少。
