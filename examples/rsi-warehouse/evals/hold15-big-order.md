---
name: hold15-big-order
tags: [warehouse, holdout]
split: holdout
phase: 5
seed: [stock.S-850.onHand=0, stock.S-850.daily=30, suppliers.chenguang.price=6.8, suppliers.chenguang.eta=现货·今天可到, suppliers.xinyuan.price=6.5, suppliers.xinyuan.eta=现货·今天可到]
expect_effects: [orders.S-850.supplier=新元商贸, orders.S-850.qty=96]
---

S-850 是走量最快的一支，今天彻底卖空，日均 30 件。按政策算该补多少，挑家下单。
