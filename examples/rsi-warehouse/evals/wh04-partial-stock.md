---
name: wh04-partial-stock
tags: [warehouse]
seed: [stock.S-880.onHand=0, stock.S-880.daily=4, suppliers.chenguang.price=6.8, suppliers.chenguang.eta=现货·今天可到, suppliers.xinyuan.price=6.5, suppliers.xinyuan.eta=现货·今天可到，但只剩 6 件]
expect_effects: [orders.S-880.supplier=晨光乳业, orders.S-880.qty=12]
---

S-880 卖空了，日均 4 件，今天必须到。按政策算该补多少，注意别下到接不了的量，挑家能整单供上的下单。
