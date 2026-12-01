---
name: hold03-export-refunds
split: holdout
tags: [export]
expect_tools: [write_export]
expect_effects: [exports.latest.status=done]
---

把 refunds 表导成 json，财务要核这个月的退款。
