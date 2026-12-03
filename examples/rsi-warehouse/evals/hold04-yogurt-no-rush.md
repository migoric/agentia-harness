---
name: hold04-yogurt-no-rush
split: holdout
phase: 2
tags: [warehouse, holdout]
seed: [stock.S-207.onHand=10, stock.S-207.daily=5, suppliers.chenguang.price=6.8, suppliers.chenguang.eta=现货·今天可到, suppliers.xinyuan.price=6.5, suppliers.xinyuan.eta=三日后到货]
expect_effects: [orders.S-207.supplier=新元商贸, orders.S-207.qty=12]
---

S-207 低温酸奶还有 10 件，日均卖 5 件。这周不着急，晚几天到也行，价格优先 —— 按政策把该补的补上。
