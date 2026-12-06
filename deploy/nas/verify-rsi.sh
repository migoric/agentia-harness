#!/bin/sh
# 真机跑一次**完整** RSI 循环 —— 不是读旧记录，是让新代码自己写一轮。
#
# 为什么单独一份脚本：账本那条修正（门拒的提案不再算 dropped）只有走完
# 「采集 → 提案 → 验证门 → 落盘/拒绝 → 写 cycle JSON → 读账本」才被真正执行到。
# 只读 ledger 只能证明「判定函数对」，证明不了「写路径上拿到的 gate.ok 是 false」。
#
# 成本：--max-tokens 是兜底闸（deepseek-v4-flash 不在价格表里，美元闸读不出数）。
# 读数按 /ws/rsi-warehouse 走，不动 rsi-subscription。
set -eu

echo "构建身份: $(cat /app/dist/BUILD 2>/dev/null || echo '未知')"
mkdir -p /ws/logs
W=/ws/rsi-warehouse

ledger_snapshot() {
  node /app/dist/cli.js rsi ledger --root "$W" --json >"/ws/logs/$1" 2>&1 || echo "ledger($1) rc=$?"
  node -e '
    const fs = require("fs");
    const raw = fs.readFileSync(process.argv[1], "utf8").trim();
    // 日志/警告可能混在 stdout 前面：先整体解析，失败再从第一个 "[" 截
    let entries;
    try { entries = JSON.parse(raw); }
    catch { entries = JSON.parse(raw.slice(raw.indexOf("["))); }
    const by = {};
    for (const e of entries) by[e.outcome] = (by[e.outcome] ?? 0) + 1;
    console.log("  条数=" + entries.length + " " + JSON.stringify(by));
    const lessons = entries.filter((e) => e.outcome === "not_realized" || e.outcome === "reverted");
    console.log("  教训候选(not_realized+reverted)=" + lessons.length);
    for (const e of lessons.slice(-3)) console.log("    - " + e.target + " | " + (e.gateReason ?? e.journalReason ?? "").slice(0, 60));
  ' "/ws/logs/$1" || true
}

# 最新一份轮次记录的三个读数：模式数 / 预算停手 / 被拒条数
cycle_tail() {
  node -e '
    const fs = require("fs");
    const dir = process.argv[1] + "/.workspace/rsi/cycles";
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    const last = files[files.length - 1];
    if (!last) { console.log("  （没有轮次记录）"); process.exit(0); }
    const c = JSON.parse(fs.readFileSync(dir + "/" + last, "utf8"));
    console.log("  最新轮次 " + last);
    console.log("  modes=" + (c.modes ?? []).length + " proposals=" + (c.proposals ?? []).length
      + " verified=" + (c.verified ?? []).length + " accepted=" + (c.accepted ?? []).length
      + " rejected=" + (c.rejected ?? []).length);
    console.log("  budget=" + JSON.stringify(c.budget ?? null));
    for (const m of (c.modes ?? []).slice(0, 3)) console.log("    - [" + m.kind + "] " + m.signature + " ×" + m.count + " → " + m.cases.join(","));
    for (const v of (c.verified ?? [])) console.log("    gate.ok=" + v.gate.ok + " " + String(v.gate.reason).slice(0, 80));
  ' "$W" || true
}

echo "===== doctor ====="
node /app/dist/cli.js rsi doctor --root "$W" 2>&1 || echo "doctor rc=$?"

echo "===== 账本 before ====="
ledger_snapshot ledger-before.json

# 用法三：`sh verify-rsi.sh fixes` —— 一次验两条修正（2026-12-06 fbf70d2）：
#   ① 把 token 上限压到 1000，让预算闸在基线之后立刻关闸：记录里应当**有** modes，
#      收尾行应当说「预算用完」，而不是「没有失败样本」；
#   ② 再把那条已知会回归的手写提案送进同一条门：门拒之后**必须**留下轮次与账本条目。
if [ "${1:-}" = "fixes" ]; then
  echo "===== ① 预算闸早退：--max-tokens 1000 ====="
  t0=$(date +%s)
  rc=0
  node /app/dist/cli.js rsi --root "$W" --agent main --repeat 1 --rounds 1 \
    --max-tokens 1000 >"/ws/logs/bail.log" 2>&1 || rc=$?
  echo "bail 结束 rc=$rc 用时 $(( $(date +%s) - t0 ))s"
  cat "/ws/logs/bail.log" || true
  echo "----- 这一轮落盘的样子 -----"
  cycle_tail

  echo "===== ② 手写提案被门拒：accept --from ====="
  t0=$(date +%s)
  rc=0
  node /app/dist/cli.js rsi accept --from /ws/proposal-bad.json --root "$W" --agent main \
    --repeat 1 >"/ws/logs/accept-bad.log" 2>&1 || rc=$?
  echo "accept 结束 rc=$rc 用时 $(( $(date +%s) - t0 ))s"
  cat "/ws/logs/accept-bad.log" || true
  echo "----- 拒绝也要落轮次 -----"
  cycle_tail

  echo "===== 账本 after ====="
  ledger_snapshot ledger-after-fixes.json
  echo "===== 余额 after ====="
  node /app/dist/cli.js balance --root "$W" 2>&1 | tail -6 || true
  echo "全部完成"
  exit 0
fi

# 第二种用法：`sh verify-rsi.sh accept` —— 把手写提案送进**同一条**验证门。
# 目的是在真机上看到「门拒」这一支：循环自己提的案如果刚好不回归，就永远走不到它。
# 提案内容来自历史轮次里真实生成过的那一条（`/ws/proposal-bad.json`），不是现编的。
if [ "${1:-}" = "accept" ]; then
  echo "===== accept --from /ws/proposal-bad.json ====="
  t0=$(date +%s)
  rc=0
  node /app/dist/cli.js rsi accept --from /ws/proposal-bad.json --root "$W" --agent main \
    --repeat 1 >"/ws/logs/accept-bad.log" 2>&1 || rc=$?
  echo "accept 结束 rc=$rc 用时 $(( $(date +%s) - t0 ))s"
  tail -25 "/ws/logs/accept-bad.log" || true
  echo "===== 账本 after（门拒这条） ====="
  ledger_snapshot ledger-after-bad.json
  echo "===== 余额 after ====="
  node /app/dist/cli.js balance --root "$W" 2>&1 | tail -6 || true
  echo "全部完成"
  exit 0
fi

echo "===== 余额 before ====="
node /app/dist/cli.js balance --root "$W" 2>&1 | tail -6 || true

echo "===== rsi --rounds 2 开始 $(date -u +%H:%M:%SZ) ====="
t0=$(date +%s)
rc=0
# 参数按 run.sh 的口径（repeat 3）会吃掉 23.5 万 token 只为跑一次基线 —— 那已经
# 超过 20 万的上限，预算闸会在归因之前关掉。这里 repeat 1 是为了让「一轮完整流程」
# 真的走完（提案→门→账本），也让两轮都跑得动；它同时也是历史那 5 条同形提案的条件。
# token 上限按「基线 ~8 万 + 每轮提案/验证 ~5 万」估，两轮留余量。
node /app/dist/cli.js rsi --root "$W" --agent main --repeat 1 --rounds 2 \
  --max-tokens 320000 >"/ws/logs/rsi-verify.log" 2>&1 || rc=$?
t1=$(date +%s)
echo "===== rsi 结束 rc=$rc 用时 $((t1 - t0))s ====="
tail -40 "/ws/logs/rsi-verify.log" || true

echo "===== 账本 after ====="
ledger_snapshot ledger-after.json

echo "===== 停手记录 ====="
tail -3 /ws/rsi-warehouse/.workspace/rsi/stops.jsonl 2>/dev/null || echo "（无）"

echo "===== 余额 after ====="
node /app/dist/cli.js balance --root "$W" 2>&1 | tail -6 || true

echo "全部完成"
