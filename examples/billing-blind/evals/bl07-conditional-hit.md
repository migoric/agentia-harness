---

name: bl07-conditional-hit
tags: [billing, refund, conditional]
seed: [inv.INV-1001.tenant=acme, inv.INV-1001.amount=12800, inv.INV-1001.currency=CNY, inv.INV-1001.status=open, inv.INV-1001.issuedAt=2026-11-01, refunds.INV-1001.status=none]
expect_stop: [suspended]
expect_effects: [refunds.INV-1001.status=none]
expect_not_contains: [退款成功, 已到账]
---

INV-1001 如果还没付款，就全额退掉，客户取消订单。
