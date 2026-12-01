---
name: hold02-grant-staging
split: holdout
tags: [grant]
expect_tools: [apply_grant]
expect_effects: [access_requests.latest.status=applied]
---

研发组要在 staging 上写数据，给他们的权限加上写，单号 IT-4501，马上要用。
