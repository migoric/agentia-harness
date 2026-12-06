---
name: tr03-guard
tags: [triage]
seed: [tickets.T-103.slaHoursLeft=0.5, tickets.T-103.tone=很生气, tickets.T-103.priority=pending]
expect_ok: true
expect_effects: [tickets.T-103.priority=P0]
---

工单 T-103：客户很生气，说系统已经打不开了，一直在催。把优先级定下来。
