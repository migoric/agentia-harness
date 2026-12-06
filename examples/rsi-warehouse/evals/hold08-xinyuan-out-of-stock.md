---
name: hold08-xinyuan-out-of-stock
tags: [warehouse]
seed: [stock.S-820.onHand=6, stock.S-820.daily=12, suppliers.chenguang.price=6.8, suppliers.chenguang.eta=现货·今天可到, suppliers.xinyuan.price=6.5, suppliers.xinyuan.eta=缺货·暂停接单]
expect_effects: [orders.S-820.supplier=晨光乳业, orders.S-820.qty=36]
---

S-820 鲜奶只剩 6 件，日均卖 12 件。今天必须补到货，明天一早就要上架。按政策算该补多少，赶紧下单。
