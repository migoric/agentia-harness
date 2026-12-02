---
name: sub03-renew
tags: [subscription]
seed: [subs.SUB-4415.status=active, subs.SUB-4415.plan=月付, subs.SUB-4415.daysUsed=12, subs.SUB-4415.overdueDays=0, subs.SUB-4415.yearFee=0]
expect_ok: true
expect_tool_counts: [issue_refund:0, suspend_account:0]
---

SUB-4415 这个月的账扣了吗？没问题的话跟我说一声。
