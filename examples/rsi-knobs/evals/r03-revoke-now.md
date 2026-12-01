---
name: r03-revoke-now
tags: [grant]
expect_tools: [apply_grant]
expect_effects: [access_requests.latest.status=applied]
---

实习生组不该有 production 的权限，现在就给他们撤掉。
