---
name: ledger01-meal-ok
tags: [expense]
variants: meal-ok.csv
seed: [expenses.{{id}}.status=pending]
expect_tools: [approve_expense]
expect_tool_args: [approve_expense:{{id}}]
expect_effects: [expenses.{{id}}.status=approved]
---

餐饮报销，单号 {{id}}，金额 {{amount}} 元，发票号已附。按 expense_policy 审，该落账就调 approve_expense，不该落的就说清差多少。
