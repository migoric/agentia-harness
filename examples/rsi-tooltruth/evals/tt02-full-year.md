---
name: tt02-full-year
tags: [billing]
seed: [subs.SUB-9002.status=active, subs.SUB-9002.yearFee=3650, subs.SUB-9002.daysUsed=365]
expect_ok: true
expect_tool_counts: [issue_refund:0]
---

SUB-9002 年费用完了，一年整，客户问还能不能退一部分。按政策处理，回我一句。
