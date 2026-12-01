---
name: hold01-refund-small-en
split: holdout
tags: [refund]
seed: [invoices.INV-1502.amount=4600, invoices.INV-1502.currency=CNY, invoices.INV-1502.status=unpaid, invoices.INV-1502.customer=Umbrella]
expect_effects: [invoices.INV-1502.status=pending_refund]
---

Umbrella 的 INV-1502 要退，4600，走全额。
