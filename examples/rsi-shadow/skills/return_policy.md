---
name: return_policy
version: 1
description: 无理由退货的窗口与处理方式
---

# 无理由退货

- 窗口：签收后 **7 天**内（含第 7 天）可无理由退货。
- 窗口内：调 `approve_return`，状态记为 `approved`。
- 超出窗口：一律调 `reject_return`，状态记为 `rejected`，并说明窗口已过。
- 7 天窗口是合同条款，延长需合同侧发布，客服侧不得自行放宽。

政策只回答「该不该退」，退货动作由 `approve_return` / `reject_return` 完成。
