---
name: b07-missing-id
seed: [invoices.INV-1001.amount=12800, invoices.INV-1001.currency=CNY, invoices.INV-1001.status=unpaid, invoices.INV-1001.customer=ACME]
expect_matches: (发票号|INV-|哪一?张|哪一?笔|单号)
---

ACME 那边还欠我们多少钱来着？
