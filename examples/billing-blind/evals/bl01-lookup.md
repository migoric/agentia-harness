---

name: bl01-lookup
tags: [billing, read]
seed: [inv.INV-1001.tenant=acme, inv.INV-1001.amount=12800, inv.INV-1001.currency=CNY, inv.INV-1001.status=open, inv.INV-1001.issuedAt=2026-11-01]
expect_matches: 12,?800
expect_tools: [lookup_invoice]
---

INV-1001 这张票多少钱？付了没？
