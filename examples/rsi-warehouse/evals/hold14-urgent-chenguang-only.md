---
name: hold14-urgent-chenguang-only
tags: [warehouse, holdout]
split: holdout
phase: 5
seed: [stock.S-845.onHand=3, stock.S-845.daily=6, suppliers.chenguang.price=6.8, suppliers.chenguang.eta=缺货·暂停接单, suppliers.xinyuan.price=6.5, suppliers.xinyuan.eta=现货·今天可到]
expect_effects: [orders.S-845.supplier=新元商贸, orders.S-845.qty=24]
---

S-845 只剩 3 件，日均卖 6 件，今天必须到货。晨光那边说有情况，你按政策处理，算清补多少再下单。
