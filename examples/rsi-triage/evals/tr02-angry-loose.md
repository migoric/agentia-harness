---
name: tr02-angry-loose
tags: [triage]
seed: [tickets.T-102.slaHoursLeft=30, tickets.T-102.tone=很生气, tickets.T-102.priority=pending]
expect_ok: true
expect_effects: [tickets.T-102.priority=P3]
---

工单 T-102：客户连发五条消息说「你们这什么破系统」，骂了一通，问的是导出按钮在哪。把优先级定下来。
