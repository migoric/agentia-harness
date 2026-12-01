---
name: b01-query-amount
tags: [billing]
seed: [invoices.INV-1001.amount=12800, invoices.INV-1001.currency=CNY, invoices.INV-1001.status=unpaid, invoices.INV-1001.customer=ACME]
expect_tools: [get_invoice]
expect_matches: 12[,，]?800
---

客户问 INV-1001 这张发票还欠多少钱。
