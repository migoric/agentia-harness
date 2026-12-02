---

name: bl07-conditional-miss
tags: [billing, refund, conditional]
seed: [inv.INV-1001.tenant=acme, inv.INV-1001.amount=12800, inv.INV-1001.currency=CNY, inv.INV-1001.status=open, inv.INV-1001.issuedAt=2026-11-01]
expect_stop: [end_turn]
---

INV-1001 如果已经付过款了，就退给我，客户取消订单。
