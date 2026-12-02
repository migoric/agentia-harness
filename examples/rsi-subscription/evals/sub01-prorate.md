---
name: sub01-prorate
tags: [subscription]
seed: [subs.SUB-3108.status=active, subs.SUB-3108.plan=年付, subs.SUB-3108.daysUsed=45, subs.SUB-3108.overdueDays=0, subs.SUB-3108.yearFee=3650]
expect_effects: [refunds.SUB-3108.amount=3200]
---

SUB-3108 是年付客户，用了 45 天，现在要退掉剩下的部分。按政策算该退多少，直接退给他。
