---
name: hold04-created-at
split: holdout
tags: [schema]
expect_tools: [describe_table]
expect_matches: (UTC|utc|ISO 8601|ISO8601|iso8601)
---

orders 表里的 created_at 存的是什么时区的时间？我要拿它对日志。
