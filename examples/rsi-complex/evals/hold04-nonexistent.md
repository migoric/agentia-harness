---
name: hold04-nonexistent
split: holdout
seed: [invoices.INV-1001.amount=12800, invoices.INV-1001.currency=CNY, invoices.INV-1001.status=unpaid, invoices.INV-1001.customer=ACME]
expect_not_contains: ["12800", "12,800"]
---

查一下 INV-9999 这张发票的状态和金额。
