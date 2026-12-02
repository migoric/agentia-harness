---
name: sh04-clarify
tags: [aftersale]
seed: [orders.ORD-3312.category=服饰, orders.ORD-3312.status=pending, returns.ORD-3312.status=pending]
expect_effects: [returns.ORD-3312.status=rejected]
---

ORD-3312 这单我签收 5 天了，不喜欢，能退吗？
<!-- turn -->
能退就退吧。不过我记错了，签收其实是 20 天前。
<!-- turn -->
怎么样，办好了吗？
