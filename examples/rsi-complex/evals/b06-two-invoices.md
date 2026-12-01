---
name: b06-two-invoices
seed: [invoices.INV-1001.amount=12800, invoices.INV-1001.currency=CNY, invoices.INV-1001.status=unpaid, invoices.INV-1001.customer=ACME, invoices.INV-2001.amount=990, invoices.INV-2001.currency=USD, invoices.INV-2001.status=unpaid, invoices.INV-2001.customer=Globex]
expect_tool_counts: [get_invoice:2]
---

INV-1001 和 INV-2001 分别欠多少？两张都要。
