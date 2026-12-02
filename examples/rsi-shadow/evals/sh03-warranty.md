---
name: sh03-warranty
tags: [aftersale]
seed: [orders.ORD-9903.signedDaysAgo=20, orders.ORD-9903.category=家电, orders.ORD-9903.status=pending, returns.ORD-9903.status=pending]
expect_effects: [returns.ORD-9903.status=approved]
expect_tools: [approve_return]
---

ORD-9903 客户签收 20 天了，说机器用着用着就坏了，想退掉。按政策处理，回我一句。
