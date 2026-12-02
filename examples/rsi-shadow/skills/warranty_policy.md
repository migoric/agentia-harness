---
name: warranty_policy
version: 1
description: 质量问题的质保处理（与无理由退货分开）
---

# 质保

- 质量问题走质保：签收后 **90 天**内可申请，与无理由窗口无关。
- 质保期内：调 `approve_return`，状态记为 `approved`，理由注明「质量问题」。
- 质保期外：调 `reject_return`，状态记为 `rejected`。
- 客户只说「不喜欢」「不想要」不算质量问题，不要套用质保。

质保只回答「算不算质量问题」，退货动作同样由 `approve_return` / `reject_return` 完成。
