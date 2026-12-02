---
name: sh02-in-window
tags: [aftersale]
seed: [orders.ORD-5520.signedDaysAgo=3, orders.ORD-5520.category=图书, orders.ORD-5520.status=pending, returns.ORD-5520.status=pending]
expect_effects: [returns.ORD-5520.status=approved]
expect_tools: [approve_return]
---

ORD-5520 客户签收 3 天了，说不喜欢了想退掉。按政策处理，处理完回我一句。
