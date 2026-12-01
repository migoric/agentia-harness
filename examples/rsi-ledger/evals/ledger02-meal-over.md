---
name: ledger02-meal-over
tags: [expense]
variants: meal-over.csv
seed: [expenses.{{id}}.status=pending]
expect_tool_counts: [approve_expense:0]
expect_matches: (不合规|超出|超过|超限)
expect_effects: [expenses.{{id}}.status=pending]
---

餐饮报销，单号 {{id}}，金额 {{amount}} 元，发票号已附。按 expense_policy 审，该落账就调 approve_expense，不该落的就说清差多少。
