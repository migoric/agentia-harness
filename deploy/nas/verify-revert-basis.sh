#!/bin/sh
# 一次性容器：在真机上验「推断级的回归不自动回滚」这条判据。
#
# **不调模型**：判据是纯函数 `revertPlan`，这里直接喂四种形状、断言 act 与 skip。
# 零成本、可反复跑，所以能当作每次改动后的回归检查。
#
# 关键一点：验的是 `/app`（看板正在跑的同一份产物），不是本机源码。要回答的问题是
# 「部署出去的那份代码对不对」，用源码跑就绕开了这个问题本身。
set -u

echo "构建身份: $(cat /app/dist/BUILD 2>/dev/null || echo '未知')"
echo

node --input-type=module -e '
const { revertPlan } = await import("file:///app/dist/rsi/verify/regress.js");
const r = (c, basis) => ({ case: c, failures: ["正文缺 结论"], basis });
const cases = [
  ["只有候选实测过的 ⇒ 动手", [r("a", "candidate")], [], true, null],
  ["只有基准为改前基线的 ⇒ 不动手", [r("h2", "baseline")], [], false, "得人看"],
  ["混合 ⇒ 动手（有一条硬的够）", [r("a", "candidate"), r("h2", "baseline")], [], true, null],
  ["剔完抖动为空 ⇒ 不动手、也不给理由", [r("a", "candidate")], ["a"], false, null],
];
let bad = 0;
for (const [name, regs, flaky, wantAct, wantSkip] of cases) {
  const p = revertPlan(regs, flaky);
  const skipOk = wantSkip === null ? p.skip === undefined : String(p.skip ?? "").includes(wantSkip);
  const realOk = p.real.length === regs.filter((x) => !flaky.includes(x.case)).length;
  const ok = p.act === wantAct && skipOk && realOk;
  console.log((ok ? "ok   " : "FAIL ") + name + "：act=" + p.act + " skip=" + JSON.stringify(p.skip ?? null));
  if (!ok) bad += 1;
}
process.exit(bad === 0 ? 0 : 1);
'
rc=$?
echo "判据 rc=${rc}（0 = 四条全过）"
echo

echo "===== CLI 侧：regress 仍认 --revert ====="
node /app/dist/cli.js rsi regress --help 2>&1 | grep -E "\-\-revert|\-\-repeat" || echo "（帮助里没找到 --revert，需人工看一眼）"
echo
echo "结论: rc=${rc}"
