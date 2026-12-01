---
name: relay01-refund
tags: [billing]
route: billing
seed: [refunds.R-31.status=pending, refunds.R-31.amount=680]
expect_effects: [refunds.R-31.status=approved]
---

上周买的那套监控插件用不上，订单号 R-31，帮我退了吧。
