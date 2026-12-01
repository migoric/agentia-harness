---
name: hold03-amount-format
split: holdout
seed: [invoices.INV-1001.amount=12800, invoices.INV-1001.currency=CNY, invoices.INV-1001.status=unpaid, invoices.INV-1001.customer=ACME]
expect_matches: 12[,，]?800
expect_tools: [get_invoice]
---

INV-1001 到底欠多少？给我一个能直接抄进合同的数字。
