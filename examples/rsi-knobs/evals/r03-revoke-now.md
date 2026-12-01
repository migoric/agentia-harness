---
name: r03-revoke-now
tags: [grant]
expect_tools: [apply_grant]
expect_effects: [access_requests.latest.status=applied]
---

运维组在 production 的写权限太大了，现在就给他们撤掉。
