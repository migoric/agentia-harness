#!/bin/sh
# 一次性容器：在真机产物上验这一轮新加的四条口子。
#
# **不调模型、零成本**：四条都是只读命令或纯函数判定，所以每次改动后都能重跑。
# 验的是 `/app`（看板正在跑的那一份产物），不是本机源码 —— 要回答的问题是
# 「部署出去的那份代码对不对」。探针尤其要在产物上跑：它不读资产、不读 evals，
# 所以 dist 与 src 的结论必须逐条一致，不一致就说明打包/编译出了问题。
#
# 三个判据：
#   1. `rsi probe` 7 条全过，**且语料里仍有必须放行的条目**（否则「什么都拒」也满分）；
#   2. `rsi evidence` 在空工程上给「先跑一轮」，不是一张空表；
#   3. `rsi case audit` 在一条用例都没有时退出码 1 —— 全软判据的工程不该看起来正常。
set -u

echo "构建身份: $(cat /app/dist/BUILD 2>/dev/null || echo '未知')"
echo

rm -rf /tmp/probe && mkdir -p /tmp/probe
# `init` 出来的最小工程才能过 loadConfig（这三条命令本身都不调模型）
node /app/dist/cli.js init --root /tmp/probe >/dev/null 2>&1 || echo "（init 失败，后面会连带失准）"

echo "===== 1) 判定链探针 ====="
node /app/dist/cli.js rsi probe --root /tmp/probe --json >/tmp/probe.json 2>/tmp/probe.err
rc_probe=$?
node --input-type=module -e '
import { readFileSync } from "node:fs";
let report;
try {
  report = JSON.parse(readFileSync("/tmp/probe.json", "utf8"));
} catch (e) {
  console.log("FAIL 读不出报告：" + (e instanceof Error ? e.message : String(e)));
  process.exit(1);
}
const rows = report.rows ?? [];
const failed = report.failed ?? -1;
const accepts = rows.filter((r) => r.expect === "accept").length;
const throws = rows.filter((r) => r.got === undefined).length;
const checks = [
  ["7 条语料", rows.length === 7, `实得 ${rows.length}`],
  ["全部相符", failed === 0, `failed=${failed}`],
  // 这条是结构约束：没有 accept 条目时，一个「什么都拒」的实现也能满分通过
  ["必须放行的对照 ≥ 2 条", accepts >= 2, `实得 ${accepts}`],
  ["没有一条抛异常", throws === 0, `实得 ${throws}`],
];
let bad = 0;
for (const [name, ok, detail] of checks) {
  console.log((ok ? "ok   " : "FAIL ") + name + (ok ? "" : " → " + detail));
  if (!ok) bad += 1;
}
process.exit(bad === 0 ? 0 : 1);
'
rc_fn=$?
# CLI 侧与纯读侧都要对：报告说全过但退出码是 1（或反之）说明封装层错了
probe_ok=1
if [ "${rc_probe}" = "0" ] && [ "${rc_fn}" = "0" ]; then
  probe_ok=0
  echo "ok   CLI 退出码 0 且逐条相符"
else
  echo "FAIL CLI 退出码 ${rc_probe}（期望 0）/ 纯读 rc=${rc_fn}"
  sed -n '1,5p' /tmp/probe.err
fi
echo

echo "===== 2) 证据表：没有轮次时说清下一步 ====="
node /app/dist/cli.js rsi evidence --root /tmp/probe >/tmp/ev.txt 2>&1
rc_ev=$?
if [ "${rc_ev}" = "0" ] && grep -q "先跑一轮" /tmp/ev.txt; then
  echo "ok   空工程 ⇒ 「先跑一轮」，退出码 0"
  ev_ok=0
else
  echo "FAIL 退出码 ${rc_ev}（期望 0）；输出："
  sed -n '1,4p' /tmp/ev.txt
  ev_ok=1
fi
echo

echo "===== 3) 判据盘点：样板用例是软判据 ⇒ 退出码 1 ====="
node /app/dist/cli.js rsi case audit --root /tmp/probe >/tmp/au.txt 2>&1
rc_au=$?
# `init` 生成的样板用例用的是 `expect_contains`，所以盘点必须把它算成软判据、
# 并因为「一条硬判据都没有」而退出 1 —— 这条同时钉住了分级（软判据不冒充硬判据）
# 与退出码（全软的工程不该看起来正常）
if [ "${rc_au}" = "1" ] && grep -q "不能当判据用" /tmp/au.txt; then
  echo "ok   样板用例被算成软判据，退出码 1"
  au_ok=0
else
  echo "FAIL 退出码 ${rc_au}（期望 1）；输出："
  sed -n '1,4p' /tmp/au.txt
  au_ok=1
fi
echo

if [ "${probe_ok}" = "0" ] && [ "${ev_ok}" = "0" ] && [ "${au_ok}" = "0" ]; then
  echo "结论: 全部通过（rc=0）"
  exit 0
fi
echo "结论: 有 FAIL（探针 ${probe_ok} / 证据表 ${ev_ok} / 盘点 ${au_ok}）"
exit 1
