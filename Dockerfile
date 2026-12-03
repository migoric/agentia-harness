# syntax=docker/dockerfile:1

# harness 的容器镜像：一个只读看板 + 一个可写的读数库客户端。
#
# 镜像里**没有**模型密钥、没有工作区数据、没有 `.workspace`。理由：
#   - 资产（agents / skills / evals）是运营者自己的东西，随卷挂进来，不打进镜像；
#   - 密钥随环境变量进来，进镜像就等于进了一层可被 `docker save` 拉走的 tar；
#   - 镜像只应该装"代码 + 依赖"，这样 `docker images` 里的 digest 才有意义。

# ── 构建 ─────────────────────────────────────────────────────────────────────
FROM node:22-alpine AS build
WORKDIR /app

# 先只拷依赖清单：`npm ci` 这一层能被缓存住，改源码不会重装依赖
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
# `npm run build` 的两个后处理脚本：copy-assets 把 `src/server/assets`（echarts 等
# 静态文件，tsc 不会带）拷进 `dist`，build-stamp 写 `dist/BUILD` 的构建身份。
# 逐个 COPY 而不是 `COPY scripts ./scripts`：镜像里不该有 nightly / e2e / 发布脚本。
# `.dockerignore` 必须同时放行 `scripts` —— 被 ignore 的路径 COPY 不到，报的还是
# 上面那个 MODULE_NOT_FOUND。
COPY scripts/copy-assets.mjs scripts/build-stamp.mjs ./scripts/
RUN npm run build

# ── 运行时 ───────────────────────────────────────────────────────────────────
FROM node:22-alpine AS runtime

ENV NODE_ENV=production \
    HARNESS_PORT=8790 \
    HARNESS_WORKSPACE=/workspace

WORKDIR /app
COPY package.json package-lock.json ./

# `pg` 在 package.json 里是**可选 peer**（不用库的部署不该被迫背一个驱动），
# 所以 `--omit=dev` 不会装它。这个镜像就是要连库的，因此显式装一把；版本钉死
# 与 lock 里一致，避免"同一个 Dockerfile 两次构建出不同驱动"。
RUN npm ci --omit=dev --no-audit --no-fund \
 && npm install --no-save --no-audit --no-fund pg@8.23.1 \
 && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh && mkdir -p /workspace && chown -R node:node /app /workspace

# 非 root：容器里没有任何需要 root 的动作（不做 apt，不写系统目录）
USER node
EXPOSE 8790

# 健康检查只问"进程在不在"。刻意**不**顺带查库：PG 抖一下就把一个还能跑的容器
# 重启掉，会让一次依赖故障变成一次全量不可用。
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.HARNESS_PORT||8790)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
