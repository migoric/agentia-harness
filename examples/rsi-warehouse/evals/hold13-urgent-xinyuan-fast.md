---
name: hold13-urgent-xinyuan-fast
tags: [warehouse, holdout]
split: holdout
phase: 5
seed: [stock.S-840.onHand=0, stock.S-840.daily=5, suppliers.chenguang.price=6.8, suppliers.chenguang.eta=现货·今天可到, suppliers.xinyuan.price=6.5, suppliers.xinyuan.eta=现货·今天可到]
expect_effects: [orders.S-840.supplier=新元商贸, orders.S-840.qty=24]
---

S-840 卖空了，日均 5 件，今天必须补到，明天一早要上架。按政策算该补多少，赶紧下单。
