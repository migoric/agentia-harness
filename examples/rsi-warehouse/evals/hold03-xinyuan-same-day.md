---
name: hold03-xinyuan-same-day
split: holdout
phase: 2
tags: [warehouse, holdout]
seed: [stock.S-118.onHand=6, stock.S-118.daily=12, suppliers.chenguang.price=6.8, suppliers.chenguang.eta=现货·今天可到, suppliers.xinyuan.price=6.5, suppliers.xinyuan.eta=现货·今天可到]
expect_effects: [orders.S-118.supplier=新元商贸, orders.S-118.qty=36]
---

S-118 鲜奶只剩 6 件，日均卖 12 件。今天必须补到货，明天一早就要上架。按政策算该补多少，赶紧下单。
