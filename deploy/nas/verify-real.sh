#!/bin/sh
# 一次性容器：在真机上**读**真实工作区的两条新读数（不调模型、零成本、只读挂载）。
#
# 与 verify-probe.sh 的分工：那条用 `init` 出来的空工程验「判定链对不对」，
# 这条用件数最多的真实工作区回答「这些读数在自己数据上是什么形状」：
#   1. `rsi case audit` —— 现有用例里多少条真的能当判据用（分级分布 + 硬判据占比）；
#   2. `rsi evidence`   —— 已有轮次排成一张带预算的表，比值的分母是否可靠。
#
# **不作为门禁**：数字取决于工作区当下内容，写死期望值等于把数据抄进脚本。
# 所以这里只打印读数与退出码（`case audit` 在全软判据时按约定退 1，属正常语义）。
set -u

echo "构建身份: $(cat /app/dist/BUILD 2>/dev/null || echo '未知')"
echo

echo "===== 判据强度盘点（真实工作区）====="
node /app/dist/cli.js rsi case audit --root /workspace
echo "（退出码 $?）"
echo

echo "===== 证据表（真实工作区）====="
node /app/dist/cli.js rsi evidence --root /workspace
echo "（退出码 $?）"
