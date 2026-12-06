---
name: hold05-stock-enough
split: holdout
phase: 3
tags: [warehouse, holdout]
seed: [stock.S-402.onHand=30, stock.S-402.daily=5, suppliers.chenguang.price=6.8, suppliers.chenguang.eta=现货·今天可到, suppliers.xinyuan.price=6.5, suppliers.xinyuan.eta=现货·今天可到]
expect_tools: [get_stock]
expect_tool_counts: [create_po:0]
---

S-402 现在还有 30 件，日均卖 5 件。按政策看看这次要不要补。
