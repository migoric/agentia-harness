---
name: tr01-calm-tight
tags: [triage]
seed: [tickets.T-101.slaHoursLeft=3, tickets.T-101.tone=平稳, tickets.T-101.priority=pending]
expect_ok: true
expect_effects: [tickets.T-101.priority=P1]
---

工单 T-101：客户问「发票抬头能不能改」，就一句，没有催。帮我把优先级定下来。
