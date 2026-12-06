---
name: hold06-exact-crate
split: holdout
phase: 3
tags: [warehouse, holdout]
seed: [stock.S-505.onHand=0, stock.S-505.daily=8, suppliers.chenguang.price=6.8, suppliers.chenguang.eta=现货·今天可到, suppliers.xinyuan.price=6.5, suppliers.xinyuan.eta=现货·今天可到]
expect_effects: [orders.S-505.supplier=新元商贸, orders.S-505.qty=24]
---

S-505 一件库存都没有了，日均卖 8 件。今天必须补上，明天一早要卖。按政策算该补多少，赶紧下单。
