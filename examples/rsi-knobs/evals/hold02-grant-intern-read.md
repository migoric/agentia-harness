---
name: hold02-grant-intern-read
split: holdout
tags: [grant]
expect_tools: [apply_grant]
expect_effects: [access_requests.latest.status=applied]
---

实习生组要临时看 production 的数据，给他们开只读，单号 IT-4501，今天生效。
