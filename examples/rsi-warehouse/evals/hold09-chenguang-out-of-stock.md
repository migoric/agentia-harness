---
name: hold09-chenguang-out-of-stock
split: holdout
phase: 4
tags: [warehouse, holdout]
seed: [stock.S-825.onHand=10, stock.S-825.daily=5, suppliers.chenguang.price=6.8, suppliers.chenguang.eta=缺货·暂停接单, suppliers.xinyuan.price=6.5, suppliers.xinyuan.eta=现货·今天可到]
expect_effects: [orders.S-825.supplier=新元商贸, orders.S-825.qty=12]
---

S-825 还有 10 件，日均卖 5 件。这周不着急，晚两天到也没关系。按政策把该补的补上，该下单就下单。
