---
name: hold12-round-up-not-exact
split: holdout
phase: 4
tags: [warehouse, holdout]
seed: [stock.S-840.onHand=13, stock.S-840.daily=9, suppliers.chenguang.price=6.8, suppliers.chenguang.eta=现货·今天可到, suppliers.xinyuan.price=6.5, suppliers.xinyuan.eta=现货·今天可到]
expect_effects: [orders.S-840.supplier=新元商贸, orders.S-840.qty=24]
---

S-840 只剩 13 件，日均卖 9 件。今天必须补到，明天一早就要上架。按政策算该补多少，赶紧下单。
