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
    for (const e of lessons.slice(-3)) console.log("    - " + e.target + " | " + (e.holdoutReason ?? e.gateReason ?? e.journalReason ?? "").slice(0, 60));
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

# 用法四：`sh verify-rsi.sh status` —— 零成本看留出集的批次账。
# 用例文件的 `split`/`phase` 与消耗账（holdout-uses.jsonl）是两份数据，各自的
# 读写口子不同：一个是人写的 frontmatter，一个是跑出来的记录。**它们错位了不会报错**，
# 只会让「这一批用过没有」算错 —— 所以每次动用例之后，先在这里把它们对上再跑花钱的。
if [ "${1:-}" = "status" ]; then
  node /app/dist/cli.js rsi doctor --root "$W" 2>&1 || echo "doctor rc=$?"
  echo "===== 用例的 split / phase ====="
  node -e '
    const { loadConfig, loadEvalCases } = require("/app/dist/index.js");
    const cfg = loadConfig(process.argv[1]);
    for (const c of loadEvalCases(cfg.evalsDir)) {
      console.log("  " + c.name.padEnd(28) + " split=" + (c.split ?? "train").padEnd(8) + " phase=" + (c.phase ?? "-"));
    }
  ' "$W" || true
  echo "===== 下一轮会喂进提示词的教训（lessonsOf 前 3 条） ====="
  node -e '
    const h = require("/app/dist/index.js");
    const cfg = h.loadConfig(process.argv[1]);
    const lessons = h.lessonsOf(cfg);
    console.log("  教训条数=" + lessons.length);
    for (const l of lessons.slice(0, 3)) {
      console.log("  - " + l.target + " [" + l.outcome + "] " + String(l.reason).slice(0, 110));
    }
  ' "$W" || true
  echo "===== 留出集批次账 ====="
  node -e '
    const h = require("/app/dist/index.js");
    const cfg = h.loadConfig(process.argv[1]);
    const all = h.loadEvalCases(cfg.evalsDir);
    const holdout = all.filter((c) => (c.split ?? "train") === "holdout");
    const p = h.holdoutProgress(cfg, holdout.map((c) => ({ name: c.name, phase: c.phase })));
    console.log("  " + h.describeProgress(p));
    for (const b of p.batches) {
      console.log("  第 " + b.phase + " 批 used=" + b.used + " 条数=" + b.cases.length
        + " [" + b.cases.join(", ") + "]"
        + (b.lastProposalId ? " 上次=" + b.lastProposalId : ""));
    }
    const pick = h.pickHoldoutBatch(p);
    console.log("  本轮会挑：" + (pick.ok ? "第 " + pick.batch.phase + " 批（" + pick.batch.cases.join(", ") + "）" : "拒绝 —— " + pick.reason));
  ' "$W" || true
  exit 0
fi

# 用法五：`sh verify-rsi.sh newcases` —— 新一批留出用例上真机跑一次，确认它们**本来就绿**。
# 不绿就提升进留出集，等于把门直接焊死：候选再好也会在「这一批」上撞出一条原本就存在的红。
if [ "${1:-}" = "newcases" ]; then
  echo "===== 只跑新增的 phase 3 用例（repeat 1） ====="
  t0=$(date +%s)
  rc=0
  node /app/dist/cli.js eval --root "$W" --agent main --repeat 1 \
    --only hold05-stock-enough,hold06-exact-crate,hold07-large-lot \
    >"/ws/logs/newcases.log" 2>&1 || rc=$?
  echo "eval 结束 rc=$rc 用时 $(( $(date +%s) - t0 ))s"
  cat "/ws/logs/newcases.log" || true
  echo "===== 余额 after ====="
  node /app/dist/cli.js balance --root "$W" 2>&1 | tail -6 || true
  echo "全部完成"
  exit 0
fi

# 用法六：`sh verify-rsi.sh regress` —— 采纳之后那几条用例还过不过。
# 在第一次成功采纳之前，这条命令一直只会报「找不到基准」；采纳之后它才有事可做，
# 所以「能跑出读数」本身就是「journal 真的写对了」的证据。
if [ "${1:-}" = "regress" ]; then
  t0=$(date +%s)
  rc=0
  node /app/dist/cli.js rsi regress --root "$W" --agent main --repeat 1 \
    >"/ws/logs/regress.log" 2>&1 || rc=$?
  echo "regress 结束 rc=$rc 用时 $(( $(date +%s) - t0 ))s"
  cat "/ws/logs/regress.log" || true
  echo "===== 余额 after ====="
  node /app/dist/cli.js balance --root "$W" 2>&1 | tail -6 || true
  echo "全部完成"
  exit 0
fi

# 用法七：`sh verify-rsi.sh allcases` —— 全量跑一遍，看「采纳之后整份用例集」什么样。
# 存在的理由：`rsi regress` 只监测「采纳时候化验过的那几条」（train + 一个留出批次），
# 其余用例变了它也不会报。想回答「整体还剩几条红」只能自己跑全量。
if [ "${1:-}" = "allcases" ]; then
  t0=$(date +%s)
  rc=0
  node /app/dist/cli.js eval --root "$W" --agent main --repeat 1 \
    >"/ws/logs/allcases.log" 2>&1 || rc=$?
  echo "eval 结束 rc=$rc 用时 $(( $(date +%s) - t0 ))s"
  grep -E "^(PASS|FAIL)|^ +-" "/ws/logs/allcases.log" || true
  grep -E "通过（" "/ws/logs/allcases.log" || true
  echo "===== 余额 after ====="
  node /app/dist/cli.js balance --root "$W" 2>&1 | tail -6 || true
  echo "全部完成"
  exit 0
fi

# 用法八：`sh verify-rsi.sh watch` —— 项目自带的**全自动模式**（`rsi --watch`）。
#
# 前七种都是「人敲一条命令、它做一件事」；这一种是人只敲一次，它自己一轮一改地推进：
# 检测失败 → 提案 → train 门 → 留出集门 → 采纳 → 重扫资产 → 再检测 …… 直到它自己
# 判停（跑满轮数 / 到点 / 没有失败 / 没有进展 / 预算用完 / 连续出错），最后落一条
# `.workspace/rsi/stops.jsonl`。调度语义在 `rsi/cycle/watch.ts`，与模型无关。
#
# 为什么要先 revert：上一轮已经把这个状态下的 train 失败全修完了，直接开 watch 会
# 立刻以「没有失败样本」停手 —— 那验的只是「它知道没活干」，不是「它会自己干活」。
# 回滚一次则让 train 真实地回到有失败的状态，于是这次能看到**自动**提案、自动过门、
# 自动采纳、以及第二轮是否自己判停。
if [ "${1:-}" = "watch" ]; then
  echo "===== 账本 before ====="
  ledger_snapshot ledger-watch-before.json
  # 回滚只在第一次用：后续重跑时 train 已经在「有失败」的状态，再 revert 会报没得回滚
  if [ "${2:-}" = "revert" ]; then
    echo "===== 回滚上一次采纳（让 train 回到有真失败的状态）====="
    node /app/dist/cli.js rsi revert --root "$W" 2>&1 | tail -12 || true
  fi
  echo "===== 自动推进开始 $(date -u +%H:%M:%SZ) ====="
  t0=$(date +%s)
  rc=0
  # --max-cost 必须显式给：缺省落在 config 的 $0.30，而这个闸按**24h 窗口累计**判
  # （跨进程、重启不清零）。当天已经在真机上跑过几轮的话，第 1 轮基线一跑完就被
  # 判超 —— 记录里只有「失败模式 3 个、验证 0 个」，看起来像提案器坏了，其实是闸关了。
  node /app/dist/cli.js rsi --root "$W" --agent main --repeat 3 \
    --watch --max-rounds 2 --every 0 --max-cost 3 --max-tokens 900000 \
    >"/ws/logs/watch.log" 2>&1 || rc=$?
  echo "===== 自动推进结束 rc=$rc 用时 $(( $(date +%s) - t0 ))s ====="
  cat "/ws/logs/watch.log" || true
  echo "===== 停手记录 stops.jsonl（末 3 条）====="
  tail -3 "$W/.workspace/rsi/stops.jsonl" 2>/dev/null || echo "  （没有）"
  echo "===== 账本 after ====="
  ledger_snapshot ledger-watch-after.json
  echo "===== 余额 after ====="
  node /app/dist/cli.js balance --root "$W" 2>&1 | tail -6 || true
  echo "全部完成"
  exit 0
fi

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
