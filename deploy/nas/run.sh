#!/bin/sh
# NAS 批处理容器里的 RSI 跑批脚本。分两个工程、两种调优：
#   - rsi-warehouse：串行，与本地读数逐字对照
#   - rsi-subscription：--concurrency 3，量「用例级并发」到底省多少
#
# **这份是源，NAS 上的 `/ws/run.sh` 是它的副本。** 以前它只存在于 NAS 上，改一个字
# 都要 `unc file cat` 下来、改完再 `unc file upload` 回去，改了什么、为什么改只留在
# 会话记录里。现在改了这里再上传：
#
#   unc file upload deploy/nas/run.sh \
#     /volume1/docker/agentia-harness-rsi/ws/run.sh --on-conflict replace --yes
#
# 上传之后**不需要**重建项目：`docker-compose.rsi.yaml` 的 command 每次都 `exec
# sh /ws/run.sh`（解包只在没有 `ws.ready` 时发生），下一次 `up` 读到的就是新脚本。
#
# 为什么做成脚本而不是 compose 的 `command` 内联：compose 会把 `$d` / `$rc` / `$t0`
# 当成自己的变量插值，展开成空字符串且不报错（症状是 `=====  开始` 后面空着）。
# 写进文件，`$` 归 shell 管。
set -eu

# 构建身份从盘上读：这一步就是「跑的是不是看板那份代码」的答案。
# 不读 package.json 的版本 —— 改成「先部署验证、后升版本号」之后，同一个版本号下
# 会先后存在多个构建（见 docs/deploy.md「发版顺序」），版本号分辨不出它们。
# dist/BUILD 的第二段（git sha）才是；第三段 dirty 说明这份包不对应任何提交。
echo "构建身份: $(cat /app/dist/BUILD 2>/dev/null || echo '未知（没有 /app/dist/BUILD）')"
mkdir -p /ws/logs

run_one() {
  d=$1
  shift
  echo "===== $d 开始 $(date -u +%H:%M:%SZ) ====="
  echo "  用例数: $(ls /ws/"$d"/evals/*.md 2>/dev/null | wc -l | tr -d ' ')"
  t0=$(date +%s)
  rc=0
  # --max-tokens 是兜底闸：deepseek-v4-flash 不在价格表里，美元闸读不出数
  node /app/dist/cli.js rsi --root "/ws/$d" --agent main --repeat 3 \
    --max-tokens 500000 "$@" >"/ws/logs/$d.log" 2>&1 || rc=$?
  t1=$(date +%s)
  echo "===== $d 结束 rc=$rc 用时 $((t1 - t0))s ====="
}

run_one rsi-warehouse
run_one rsi-subscription --concurrency 3

echo "全部完成"
