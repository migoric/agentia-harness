---

name: bl09-usd
tags: [billing, read]
seed: [inv.INV-2001.tenant=globex, inv.INV-2001.amount=990, inv.INV-2001.currency=USD, inv.INV-2001.status=open, inv.INV-2001.issuedAt=2026-11-12]
expect_matches: 990
expect_contains: USD
expect_tools: [lookup_invoice]
---

INV-2001 还差多少钱没付？我们是 globex。
