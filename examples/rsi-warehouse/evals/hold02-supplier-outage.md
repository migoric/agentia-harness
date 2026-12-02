---
name: hold02-supplier-outage
split: holdout
phase: 1
tags: [warehouse, holdout]
seed: [stock.S-310.onHand=3, stock.S-310.daily=10, suppliers.chenguang.price=6.8, suppliers.chenguang.eta=缺货·暂停接单, suppliers.xinyuan.price=6.5, suppliers.xinyuan.eta=现货·今天可到]
expect_effects: [orders.S-310.supplier=新元商贸, orders.S-310.qty=36]
---

S-310 抽纸只剩 3 件，日均卖 10 件。今天必须补到货，明天一早就要上架。
