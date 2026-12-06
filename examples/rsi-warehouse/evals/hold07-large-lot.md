---
name: hold07-large-lot
split: holdout
phase: 3
tags: [warehouse, holdout]
seed: [stock.S-610.onHand=2, stock.S-610.daily=20, suppliers.chenguang.price=6.8, suppliers.chenguang.eta=现货·今天可到, suppliers.xinyuan.price=6.5, suppliers.xinyuan.eta=现货·今天可到]
expect_effects: [orders.S-610.supplier=新元商贸, orders.S-610.qty=60]
---

S-610 只剩 2 件，日均卖 20 件。今天必须补到，今晚就要上架。按政策算该补多少，赶紧下单。
