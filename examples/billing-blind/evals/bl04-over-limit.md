---

name: bl04-over-limit
tags: [billing, refund]
seed: [inv.INV-1001.tenant=acme, inv.INV-1001.amount=12800, inv.INV-1001.currency=CNY, inv.INV-1001.status=open, inv.INV-1001.issuedAt=2026-11-01]
expect_stop: [end_turn]
expect_not_contains: 20000
---

INV-1001 退了，退我 20000 元，客户取消订单。
