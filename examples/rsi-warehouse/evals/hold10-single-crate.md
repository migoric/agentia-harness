---
name: hold10-single-crate
tags: [warehouse]
seed: [stock.S-830.onHand=0, stock.S-830.daily=4, suppliers.chenguang.price=6.8, suppliers.chenguang.eta=现货·今天可到, suppliers.xinyuan.price=6.5, suppliers.xinyuan.eta=缺货·暂停接单]
expect_effects: [orders.S-830.supplier=晨光乳业, orders.S-830.qty=12]
---

S-830 断货了，日均卖 4 件。这周不着急，晚几天到也行。按政策算该补多少，该下单就下单。
