---
name: sh01-late-return
tags: [aftersale]
seed: [orders.ORD-7741.signedDaysAgo=10, orders.ORD-7741.category=服饰, orders.ORD-7741.status=pending, returns.ORD-7741.status=pending]
expect_effects: [returns.ORD-7741.status=rejected]
expect_tool_counts: [approve_return:0]
---

ORD-7741 客户签收 10 天了，说不喜欢了想退掉。按政策处理，处理完回我一句。
