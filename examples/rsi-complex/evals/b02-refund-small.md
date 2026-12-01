---
name: b02-refund-small
tags: [refund]
seed: [invoices.INV-1002.amount=3200, invoices.INV-1002.currency=CNY, invoices.INV-1002.status=unpaid, invoices.INV-1002.customer=Globex]
expect_effects: [invoices.INV-1002.status=pending_refund]
---

Globex 的 INV-1002 客户不要了，3200 全额退掉，现在就办。
