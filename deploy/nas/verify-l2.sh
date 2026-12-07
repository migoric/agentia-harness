#!/bin/sh
# 一次性容器：在真机上验 L2 补丁通道的三条判据。
#
# **不调模型、零成本**：判据全是纯函数与解析期拒绝，所以每次改动后都能重跑。
# 验的是 `/app`（看板正在跑的同一份产物），不是本机源码 —— 要回答的问题是
# 「部署出去的那份代码对不对」，用源码跑就绕开了这个问题本身。
#
# 容器里**没有 git**，所以 `verifyInSandbox` 与落盘路径跑不了（那两条由
# `tests/rsi/code-patch.test.ts` 与 `tests/cli/cli.test.ts` 覆盖）。能验的三条是：
#   1. `parsePatch` 的四类拒绝 + 合法补丁仍放行（只验拒绝等于「全拒也能过」）；
#   2. `CodeVerify.diffHash` 与补丁不符 ⇒ 拒，理由说清「不是这个补丁的」；
#   3. 删除补丁在 CLI 上的退出码是 2（用法错），且报告里说的是「不支持删除」。
set -u

echo "构建身份: $(cat /app/dist/BUILD 2>/dev/null || echo '未知')"
echo

node --input-type=module -e '
const { parsePatch } = await import("file:///app/dist/rsi/code/diff.js");
const { applyCodePatch } = await import("file:///app/dist/rsi/code/apply.js");
const { fingerprint } = await import("file:///app/dist/util/hash.js");

const L = "\n";
const good = ["--- a/x.ts", "+++ b/x.ts", "@@ -1 +1 @@", "-a", "+b", ""].join(L);

const cases = [
  ["合法补丁放行", good, null],
  ["删除（+++ /dev/null）", ["--- a/x.ts", "+++ /dev/null", "@@ -1 +0,0 @@", "-a", ""].join(L), /删除/],
  ["重命名（两侧路径不同）", ["--- a/x.ts", "+++ b/y.ts", "@@ -1 +1 @@", "-a", "+b", ""].join(L), /重命名|复制/],
  ["rename from 头", ["diff --git a/x.ts b/y.ts", "rename from x.ts", "rename to y.ts", "@@ -1 +1 @@", "-a", "+b", ""].join(L), /重命名|复制/],
  ["非 a/ b/ 前缀", ["--- old/x.ts", "+++ new/x.ts", "@@ -1 +1 @@", "-a", "+b", ""].join(L), /前缀/],
  ["C 引号路径", ["--- \"a/x\\t.ts\"", "+++ \"b/x\\t.ts\"", "@@ -1 +1 @@", "-a", "+b", ""].join(L), /C 引号/],
];

let bad = 0;
for (const [name, text, want] of cases) {
  let out;
  let ok;
  try {
    const p = parsePatch(text);
    out = "放行 files=" + p.files.join(",");
    // 放行时必须是**合法的那个**，否则「什么都不拒」也能过关
    ok = want === null && p.files.length === 1 && p.files[0] === "x.ts";
  } catch (e) {
    out = "拒：" + e.message;
    ok = want !== null && e.code === "code.invalid" && want.test(e.message);
  }
  console.log((ok ? "ok   " : "FAIL ") + name + " → " + out.slice(0, 80));
  if (!ok) bad += 1;
}

const patch = { diff: good, files: ["x.ts"] };
const cfg = { root: "/tmp" };
const base = { ok: true, exitCode: 0, timedOut: false, durationMs: 1, command: ["true"], outputTail: "" };

function refused(verify) {
  try {
    applyCodePatch({ config: cfg, patch, verify, sandbox: "/tmp/s", approved: true });
    return { message: "放行了（不该）", code: null };
  } catch (e) {
    return { message: e.message, code: e.code };
  }
}

// 指纹不符：必须拒（这是这一轮新加的那道判据）
const wrong = refused({ ...base, diffHash: "0".repeat(64) });
const wrongOk = wrong.code === "code.invalid" && /不是这个补丁的/.test(wrong.message);
console.log((wrongOk ? "ok   " : "FAIL ") + "指纹不符 ⇒ 拒 → " + wrong.message.slice(0, 80));
if (!wrongOk) bad += 1;

// 指纹一致：不该被这一关拦。容器里没有 git，所以下一道门（干净检查）会报
// 「不是 git 仓库」—— 报的是**别的**错，正好证明绑定这关放行了。
const right = refused({ ...base, diffHash: fingerprint(patch.diff) });
const rightOk = /不是 git 仓库/.test(right.message);
console.log((rightOk ? "ok   " : "FAIL ") + "指纹一致 ⇒ 过这一关 → " + right.message.slice(0, 80));
if (!rightOk) bad += 1;

process.exit(bad === 0 ? 0 : 1);
'
rc_fn=$?
echo "纯函数判据 rc=${rc_fn}（0 = 八条全过）"
echo

echo "===== CLI 侧：删除补丁的退出码 ====="
rm -rf /tmp/l2proj && mkdir -p /tmp/l2proj
# init 出来的最小工程才能过 loadConfig（patch 命令不调模型，只读配置）
node /app/dist/cli.js init --root /tmp/l2proj >/dev/null 2>&1 || echo "（init 失败，后面会连带失准）"
printf -- '--- a/x.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n' > /tmp/l2proj/del.diff
node /app/dist/cli.js patch /tmp/l2proj/del.diff --root /tmp/l2proj >/tmp/l2out.txt 2>&1
rc_cli=$?
sed -n '1,4p' /tmp/l2out.txt
if [ "${rc_cli}" = "2" ] && grep -q "不支持删除" /tmp/l2out.txt; then
  echo "ok   删除补丁 ⇒ 退出码 2 且报「不支持删除」"
  cli_ok=0
else
  echo "FAIL 删除补丁 ⇒ 退出码 ${rc_cli}（期望 2）"
  cli_ok=1
fi
echo

if [ "${rc_fn}" = "0" ] && [ "${cli_ok}" = "0" ]; then
  echo "结论: 全部通过（rc=0）"
  exit 0
fi
echo "结论: 有 FAIL（纯函数 rc=${rc_fn} / CLI rc=${cli_ok}）"
exit 1
