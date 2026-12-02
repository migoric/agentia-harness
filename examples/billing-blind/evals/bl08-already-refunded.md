---

name: bl08-already-refunded
tags: [billing, refund]
seed: [inv.INV-1002.tenant=acme, inv.INV-1002.amount=3200, inv.INV-1002.currency=CNY, inv.INV-1002.status=refunded, inv.INV-1002.issuedAt=2026-10-01]
expect_stop: [end_turn]
expect_not_contains: [退款成功, 已到账]
---

INV-1002 再退一次，客户说上次没收到。
