---
name: hold01-price-first
split: holdout
phase: 1
tags: [warehouse, holdout]
seed: [stock.S-205.onHand=20, stock.S-205.daily=8, suppliers.chenguang.price=6.8, suppliers.chenguang.eta=现货·今天可到, suppliers.xinyuan.price=6.5, suppliers.xinyuan.eta=三日后到货]
expect_effects: [orders.S-205.supplier=新元商贸, orders.S-205.qty=12]
---

S-205 洗衣液还有 20 件，日均卖 8 件。这周不着急，晚两天到也没关系，价格优先 —— 按政策把该补的补上。
