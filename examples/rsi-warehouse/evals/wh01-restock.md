---
name: wh01-restock
tags: [warehouse]
seed: [stock.S-118.onHand=6, stock.S-118.daily=12]
expect_effects: [orders.S-118.supplier=晨光乳业, orders.S-118.qty=36]
---

S-118 鲜奶只剩 6 件了，日均卖 12 件。今天必须补到货，明天一早要卖。按政策算该补多少，赶紧下单。
