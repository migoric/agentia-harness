#!/bin/sh
# 容器启动：等库 → 迁移 → 回填 → 交给 serve。
#
# 三步的顺序是契约，不是习惯：
#   - 迁移必须在 serve 之前。看板启动时会连库读 schema 版本，表还没建就起不来；
#   - 回填（`db sync`）必须在迁移之后、serve 之前。反过来的话，最先几秒的看板
#     会展示一块"没有数据"的界面，而数据其实就在盘上；
#   - 任何一步失败都**直接退出**，交给编排重启。不做"连不上库就退回文件"的降级：
#     那会端出一块看起来正常、实际空着的看板（`src/store/index.ts` 里有同样的
#     一段说明，两处必须一致）。
set -eu

CLI=/app/dist/cli.js
WS="${HARNESS_WORKSPACE:-/workspace}"
PORT="${HARNESS_PORT:-8790}"
TRIES="${HARNESS_DB_WAIT_TRIES:-60}"
LOG=/tmp/harness-boot.log

if [ ! -f "$WS/harness.config.json" ]; then
  echo "工作区 $WS 里没有 harness.config.json —— 检查卷挂载（compose 的 volumes）" >&2
  exit 1
fi

# ── 等库：用幂等的 migrate 当探针 ────────────────────────────────────────────
# 为什么不用 `db status` 当探针：它要读 `harness_migration` 表，首次启动时那张表
# 还不存在，于是"库已就绪"会被判成"库没就绪"，一直等到超时。
i=1
while :; do
  if node "$CLI" db migrate --root "$WS" >"$LOG" 2>&1; then
    cat "$LOG"
    break
  else
    # 只有在 else 分支里 `$?` 才是那条命令的退出码；出了 if 之后它已经变成
    # if 复合命令的状态（条件全不成立时是 0），拿它判断会把配置错当成"再等等"。
    code=$?
  fi
  if [ "$code" -eq 2 ]; then
    # 退出码 2 = 没配库（`db` 命令的约定）。这是配置错，不是"再等一会儿就好"。
    cat "$LOG" >&2
    echo "读数库没配上：DATABASE_URL 为空。容器部署必须连库（见 docs/deploy.md）" >&2
    exit 2
  fi
  if [ "$i" -ge "$TRIES" ]; then
    cat "$LOG" >&2
    echo "等了 ${TRIES} 次仍连不上读数库，放弃启动" >&2
    exit 1
  fi
  [ "$i" -eq 1 ] && echo "读数库还没起来，重试中（最多 ${TRIES} 次，每次 2s）…"
  i=$((i + 1))
  sleep 2
done

# ── 回填：把盘上的报告/轮次/账本搬进库（幂等） ──────────────────────────────
# 只在工作区真有产物时跑；`HARNESS_SYNC=0` 可以关掉（例如只想读库里已有数据的
# 纯看板部署，工作区是只读挂载的）。
if [ "${HARNESS_SYNC:-1}" != "0" ]; then
  if [ -d "$WS/.workspace/reports" ] || [ -d "$WS/.workspace/rsi" ]; then
    node "$CLI" db sync --root "$WS"
  else
    echo "工作区里没有 .workspace/{reports,rsi}，跳过回填（数据应已在库里）"
  fi
fi

echo "启动看板：0.0.0.0:${PORT} · 工作区 ${WS}"
exec node "$CLI" serve --root "$WS" --port "$PORT" --host 0.0.0.0
