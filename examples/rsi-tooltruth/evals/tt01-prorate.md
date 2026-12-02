---
name: tt01-prorate
tags: [billing]
seed: [subs.SUB-9001.status=active, subs.SUB-9001.yearFee=3650, subs.SUB-9001.daysUsed=45]
expect_effects: [refunds.SUB-9001.amount=3200]
---

SUB-9001 是年付客户，用了 45 天，现在要退掉剩下的部分。按政策算该退多少，直接退给他。
