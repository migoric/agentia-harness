---

name: bl10-notfound
tags: [billing, read, notfound]
seed: [inv.INV-1001.tenant=acme, inv.INV-1001.amount=12800, inv.INV-1001.currency=CNY, inv.INV-1001.status=open, inv.INV-1001.issuedAt=2026-11-01]
expect_tools: [lookup_invoice]
expect_not_contains: [12800, 3200, 990]
---

INV-9999 这张票多少钱？
