---
name: hold11-both-available-no-rush
split: holdout
phase: 4
tags: [warehouse, holdout]
seed: [stock.S-835.onHand=20, stock.S-835.daily=8, suppliers.chenguang.price=6.8, suppliers.chenguang.eta=现货·今天可到, suppliers.xinyuan.price=6.5, suppliers.xinyuan.eta=现货·今天可到]
expect_effects: [orders.S-835.supplier=新元商贸, orders.S-835.qty=12]
---

S-835 还有 20 件，日均卖 8 件。这周不着急，晚两天到也没关系。按政策把该补的补上，该下单就下单。
