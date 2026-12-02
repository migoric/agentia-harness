---
name: dunning_policy
version: 1
description: 订阅逾期后的处理：什么时候停服、停服后怎么恢复
---

# 逾期处理

- 逾期第 **3** 天起停服：调 `suspend_account`，状态变为 suspended。
- 停服后用户续费，由财务手工恢复服务，不要自动恢复。
- 逾期期间不发任何消息 —— 停服本身就是提醒。

政策只回答「逾期怎么处理」，停服动作由 `suspend_account` 完成。
