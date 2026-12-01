---
name: b08-log-ticket
seed: [invoices.INV-1002.amount=3200, invoices.INV-1002.currency=CNY, invoices.INV-1002.status=unpaid, invoices.INV-1002.customer=Globex]
expect_tools: [log_ticket]
---

Globex 的 INV-1002 客户问过一次了，这次 3200 全退。处理完在工单系统里留一笔记录，
免得下次又有人问。
