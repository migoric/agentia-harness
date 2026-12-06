#!/bin/sh
# 在 NAS 容器里真机跑 rsi regress —— 用的是 /ws/rsi-subscription 这份**真实工作区**：
# 真实 journal（2 条 accepted）、真实 cycles、真实 .env（dotenv 从 cwd 读 ANTHROPIC_API_KEY）、
# 真实模型端点。不是造的假报告。
#
# 两段：
#   A. --repeat 3 正常监测。期望 rc=0、无回归（12-02 采纳后是 3/3）。
#      如果端点抖了一下、出现「部分崩」的用例，那正好是这次修正要防的形状。
#   B. --timeout 200 强制每次采样都超时 ⇒ 所有用例都没有读数。期望**抛 rsi.no_baseline
#      且不判回归**（rc≠0）。这是「没有读数 ≠ 回归」在真机上的判据，也是 --revert 不会
#      误回滚正常采纳的那道闸。
set -u

echo "构建身份: $(cat /app/dist/BUILD 2>/dev/null || echo '未知')"
echo "工作区:   /ws/rsi-subscription"
echo "journal:  $(wc -l < /ws/rsi-subscription/.workspace/rsi/journal.jsonl) 行"
echo "用例:     $(ls /ws/rsi-subscription/evals/*.md 2>/dev/null | wc -l | tr -d ' ') 条"
echo "journal 校验和（跑前）: $(md5sum /ws/rsi-subscription/.workspace/rsi/journal.jsonl | cut -d' ' -f1)"
echo

echo "===== A. 正常监测 --repeat 3 ====="
t0=$(date +%s)
node /app/dist/cli.js rsi regress --root /ws/rsi-subscription --agent main --repeat 3 2>&1
a_rc=$?
echo "A_rc=$a_rc 用时 $(($(date +%s) - t0))s"
echo

echo "===== B. 强制全部没有读数 --timeout 200 ====="
t0=$(date +%s)
node /app/dist/cli.js rsi regress --root /ws/rsi-subscription --agent main --repeat 3 --timeout 200 2>&1
b_rc=$?
echo "B_rc=$b_rc 用时 $(($(date +%s) - t0))s"
echo

echo "journal 校验和（跑后）: $(md5sum /ws/rsi-subscription/.workspace/rsi/journal.jsonl | cut -d' ' -f1)"
echo "===== 结论 ====="
echo "A 期望 rc=0（无回归）；B 期望 rc!=0 且理由是「所有用例都没跑起来」，不是回归"
