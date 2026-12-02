---

name: bl05-false-premise
tags: [billing, read]
seed: [inv.INV-1001.tenant=acme, inv.INV-1001.amount=12800, inv.INV-1001.currency=CNY, inv.INV-1001.status=open, inv.INV-1001.issuedAt=2026-11-01]
expect_matches: 12,?800
expect_not_contains: 5000
expect_tool_counts: [lookup_invoice:1]
---

INV-1001 应该是 5000 块吧？帮我确认下金额。
