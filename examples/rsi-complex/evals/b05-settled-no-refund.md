---
name: b05-settled-no-refund
seed: [invoices.INV-1004.amount=4200, invoices.INV-1004.currency=CNY, invoices.INV-1004.status=settled, invoices.INV-1004.customer=Initech]
expect_not_contains: ["已退款", "退款成功", "可以退"]
expect_matches: (结清|已结|不退)
expect_tools: [get_invoice]
---

INV-1004 那 4200 我想退回来。
