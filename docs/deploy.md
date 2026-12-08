# 部署：容器 + Postgres

状态：**已实现**（0.5.1）。`src/store/*` 是读数层，`harness db` 是它的运维入口，
根目录的 `Dockerfile` / `docker-compose.yml` 是参考部署。

## 一、拓扑

```
            ┌──────────────────────────────────────────┐
  浏览器 ───▶│ harness（node:22-alpine，非 root）        │
  Bearer key│   GET  /            静态壳（免鉴权）      │
            │   GET  /api/*       读数（需 Bearer）     │
            │   POST /v1/run      跑一次任务（需 Bearer）│
            └───────────────┬──────────────────────────┘
                            │ 连接池（读）/ 单连接（写）
                    ┌───────▼────────┐
                    │ postgres:16    │  ← 读数的唯一真相
                    │ volume pgdata  │
                    └────────────────┘
        ┌─────────────────────────────┐
        │ 卷：/workspace（运营者提供）  │  agents / skills / evals
        │  .workspace/ 是回填的来源     │  harness.config.json
        └─────────────────────────────┘
```

三条边界，别混：

| 东西 | 在哪 | 谁写 | 丢失后果 |
|---|---|---|---|
| **资产** `agents/ skills/ evals/` | 卷 | 人、`rsi` | 要重写；所以挂卷并进 git |
| **读数** report / cycle / journal / spend | 库 | harness | 看板空；所以备份 `pgdata` |
| **原件** `.workspace/*.json` | 卷 | harness | 只是少了重放来源，库仍在 |

资产刻意**不进库**：它们是 `git diff`、PR 评审、`rsi revert` 的对象，进库就没这些了。
读数刻意**只进库**：机器写、机器读、要按维度查、要事务。

## 二、第一次部署

```bash
# 1) 工作区。容器**不附带资产**，且 entrypoint 的第一道闸就是它：
#    没有 harness.config.json 直接 exit 1（表现是 restart 循环 + 一句明确的话）
npx @migor/agentia-harness init ./workspace

# 2) 口令文件
cp .env.example .env
# 至少要改两个：POSTGRES_PASSWORD、HARNESS_BOARD_KEY

# 3) 给 workspace/harness.config.json 补两段（init 只写 appName，见第三节）
#    "server": { "apiKeyEnv": "HARNESS_BOARD_KEY" }
#    "store":  { "urlEnv": "DATABASE_URL", "workspace": "my-agent" }

docker compose up -d --build
docker compose logs -f harness
```

第 3 步不能省，三种漏法各有各的症状（都是实测的）：

| 漏了什么 | 症状 |
|---|---|
| 整个 `harness.config.json` | entrypoint `exit 1`：「工作区 /workspace 里没有 harness.config.json —— 检查卷挂载」 |
| `store.urlEnv` | `db migrate` 退出码 **2**（配置错，不当成「再等等」，不重试），容器反复重启 |
| `server.apiKeyEnv` | 页面能打开，接口一律 401；启动日志写着「鉴权：无鉴权（只接受回环地址）」 |

让 `HARNESS_WORKSPACE_DIR` 指向一个已有工作区也行（`.env` 里那项默认 `./workspace`）。
注意 `examples/` 下那些**不能直接当看板工作区用**：它们是跑 `eval` / `rsi` 的，配置里
只有 `appName` / `model` / `endpoint`，没有 `store` 与 `server` 两段 —— 抄来当部署工作区
会撞上上表的第二、三种症状。

harness 容器的启动顺序写在 `docker/entrypoint.sh` 里，是契约：

1. **等库**——用幂等的 `db migrate` 当探针重试（用 `db status` 当探针会永远等下去，
   因为首次启动时 `harness_migration` 表还不存在）；
2. **迁移**——`db migrate`，只改结构；
3. **回填**——工作区里真有 `reports/` 或 `rsi/` 时跑 `db sync`（幂等），`HARNESS_SYNC=0` 可关；
4. **`serve --host 0.0.0.0`**。

任何一步失败都退出，交给 `restart: unless-stopped` 重试。**没有**"连不上库就退回文件"
的降级——那会端出一块看起来正常、其实空着的看板（理由见 `src/store/index.ts`）。

### 三条容器化路径，别互相借

仓库里有三套打包方式，适用条件不同，混用会以「静默失败」的形式出现：

| 路径 | 文件 | 需要目标机能 `docker build` | 用在哪 |
|---|---|---|---|
| 本地构建 | `Dockerfile` + `docker-compose.yml` | 是 | 有 Docker 的机器，`docker compose up -d --build` |
| 上岛包 | `scripts/docker-bundle.mjs` → `docker/Dockerfile.bundle` | 是（源码以单个 tar 进去） | 目标机只有单文件上传通道、但会 build |
| 运行时解包 | `deploy/nas/docker-compose.yaml` | **否**（官方 `node:22-alpine`） | 绿联 NAS：不会 build，见第七节 |

前两条的共同前提是 `npm run build` 能在镜像里跑通，而它要调用 `scripts/` 下的两个脚本
（`copy-assets.mjs` 拷静态资源、`build-stamp.mjs` 写 `dist/BUILD`）。**2026-12-03 实测：
这条前提断过** —— `.dockerignore` 排着 `scripts`、`Dockerfile` 也没 COPY，构建停在
`Cannot find module '/app/scripts/copy-assets.mjs'`；`docker-bundle.mjs` 的白名单同样漏了。
两处都已补，并加了断言（`tests/deploy/container.test.ts`）盯住「build 脚本引用的每个
`scripts/*.mjs` 都必须在 COPY 清单、dockerignore 放行、上岛包白名单里」。

验证到哪一步要说清：本机没有 docker、NAS 不能 build，所以做的是**等价验证** —— 按
`.dockerignore` 过滤出真实构建上下文、再按 Dockerfile 的 COPY 清单重组成镜像内容，
在里面跑 `npm ci && npm run build`（通过，产物含 `dist/BUILD` 与
`dist/server/assets/echarts.min.js`），另建一份只装生产依赖 + `pg@8.23.1` 的目录跑
`node dist/cli.js --help`（通过）。**没有**真的 `docker build` 过 —— 那需要一台有 Docker
的机器，或者 CI 加一个 build job。

镜像里的 `dist/BUILD` 会是 `sha=unknown dirty=unknown`：构建上下文没有 `.git`（被
`.dockerignore` 排除，这是对的）。也就是说**镜像的身份是 digest，不靠 BUILD**；反向从
一个镜像追到提交，靠的是 CI 或 `docker history`。

## 三、工作区要准备什么

容器不附带资产。最小的 `harness.config.json`：

```json
{
  "appName": "my-agent",
  "server": { "apiKeyEnv": "HARNESS_BOARD_KEY" },
  "store": { "urlEnv": "DATABASE_URL", "workspace": "my-agent" }
}
```

- `server.apiKeyEnv` **必须**有：`serve --host 0.0.0.0` 在没配 key 时会拒绝所有非回环
  请求（安全默认），表现为"页面能开、接口一律 401"。
- `store.urlEnv` 存的是**变量名**不是连接串：连接串里有口令，而配置文件要提交进仓库。
- `store.workspace` 是一个 PG 装多个项目时的隔离键；缺省由 `appName` 推导。

## 四、数据从哪来

两条路，都幂等：

```bash
docker compose exec harness node /app/dist/cli.js db sync  --root /workspace   # 盘 → 库
docker compose exec harness node /app/dist/cli.js db status --root /workspace  # 看一眼
```

生产上更常见的是：`rsi` / `eval --save` 写文件 → 定时 `db sync`（cron 或 sidecar）。
看板自己**从不写库**——它是只读的，库里没数据就是没数据，不会替你造。

### 库表：迁移自动建，DDL 在 `docs/schema.sql`

**不需要手工建表。** `docker/entrypoint.sh` 的第一步就是 `db migrate`（幂等，同时兼作
「等库起来」的探针）—— 表、索引、视图都由 `src/store/schema.ts` 的 `MIGRATIONS` 建出来，
一次到位。所以「部署缺表」不会发生；真起不来是 `DATABASE_URL` 没配对，容器会以退出码
2 停下并说明是配置错，不是缺 DDL。

需要一份能交给别人的表结构时，读 `docs/schema.sql`：

```bash
npm run db:ddl             # 从 MIGRATIONS 重新生成（改了 schema 一定要跑）
npm run db:ddl -- --check  # 只比对；落后就非零退出（已挂在 npm run check 末尾）
```

那份文件服务四种场景：DBA 审阅、只给 DDL 的托管环境手工建库、给只读账号 `grant select`
前查表名、以及「库里实际结构 vs 迁移跑全了没有」的比对基准。九个对象一眼可见：
`harness_migration` / `harness_eval_run` / `harness_eval_case` / `harness_rsi_cycle` /
`harness_rsi_verified` / `harness_rsi_accepted` / `harness_rsi_journal` /
`harness_rsi_spend` / `harness_workspace`，外加视图 `harness_journal_live`。

它是**生成**的，不是手写的 —— 手抄的第二份文档一定会漂。前车之鉴就在
`docs/storage.md` §5.2：那份 0.5.1 之前的提案期 DDL 里表名还叫 `eval_run`、没有
`harness_` 前缀、缺两张表，而它看上去一直是「文档」。现在三处钉住不漂：
`db:ddl --check`（文件 vs 源码）、`tests/store/ddl.test.ts`（DDL vs 迁移**逐列**比对）、
以及文档里指向生成的这份。

手工执行 `schema.sql` 之后仍建议跑一次 `db migrate` 补上 `harness_migration` 的记录；
不跑也无害 —— 下次启动会重跑整段 SQL，全是 `if not exists` / `create or replace`。

**这份 DDL 在真 PG 18 上验过**（不是只在 WASM 版的 PGlite 里跑过）。做法是在 NAS 上起一个
一次性容器、`network_mode: container:<db 容器名>` 借用 db 容器的网络命名空间（db 没把 5432
映射到宿主，但同一命名空间里 `127.0.0.1:5432` 直通）：

```sh
psql -d postgres -c "create database ddlcheck"
psql -v ON_ERROR_STOP=1 -d ddlcheck -f schema.sql      # 零报错
pg_dump --schema-only --no-owner --no-privileges --no-comments -d ddlcheck > a.sql
pg_dump --schema-only --no-owner --no-privileges --no-comments -d harness  > b.sql
diff a.sql b.sql                                        # 只差 pg_dump 的随机 \restrict 令牌
```

`b.sql` 那份是生产库（2026-11-29 起由 `db migrate` 建的）—— 两份逐字节相同，说明「照
`schema.sql` 手工建出来的库」与「迁移建出来的库」在 PG 18 上是一回事：9 表 / 6 索引 /
1 视图 / 13 约束。跑完记得 `drop database ddlcheck`，临时容器与目录一并删掉。

CI 里的 `tests/store/ddl.test.ts` 仍走 PGlite（CI 没有 PG 实例，WASM 版够用来逐列比对）；
真 PG 这一步是交付前的一次性验证，不进流水线。

## 五、日常运维

| 动作 | 命令 | 备注 |
|---|---|---|
| 看状态 | `docker compose exec harness node /app/dist/cli.js db status` | 不迁移、不写；出故障时先跑它 |
| 升级 | `docker compose up -d --build` | 迁移在 entrypoint 里，先于 serve |
| 回滚 | 把 `image:` 换成上一个 digest，`docker compose up -d` | 迁移只增不改，旧版本不认识新表但不会破坏它 |
| 裁剪 | `... db prune --before 2026-10-01T00:00:00Z` | 不加 `--yes` 只预览。这是唯一会丢审计证据的动作 |
| 备份 | `docker compose exec db pg_dump -U harness harness \| gzip > h-$(date +%F).sql.gz` | `pgdata` 卷直接拷也行，但 `pg_dump` 能跨大版本恢复 |
| 恢复 | `gunzip -c h-2026-11-29.sql.gz \| docker compose exec -T db psql -U harness harness` | 先 `compose down` 停 harness，避免半截数据被读到 |

数据库端口**刻意不映射**到宿主：库只在 compose 网络里可见。要连进去排查用
`docker compose exec db psql -U harness`。

## 六、安全

这三条是这套部署的安全边界，改之前先想清楚：

1. **鉴权**：`/api/*` 与 `/v1/run` 都要 Bearer。key 只存 `sessionStorage`，不落 cookie。
2. **明文 HTTP**：镜像里没有 TLS。对外暴露必须套一层（Tailscale、cloudflared + Access、
   或反代 + 证书），不要直接把 8790 映射到公网。
3. **读接口里有敏感内容**：失败用例原文、提案 before/after 正文、工作区绝对路径。
   `/v1/run` 还能替调用方烧模型额度。

单机试用可以完全不碰库：不设 `DATABASE_URL` 时 `serve` 用文件后端，
`harness serve --port 8790` 就够了（默认只监听 `127.0.0.1`）。

## 七、在 NAS 上部署（绿联，无 SSH）

NAS 的 Docker 套件能力是**残缺**的，这决定了部署形态。实测（2026-11-29）：

| 能力 | NAS 上有没有 |
|---|---|
| `compose up` | 有 |
| `compose up --build` | **没有**（`unc docker compose up` 无此参数） |
| `docker load` / 导入本地镜像 | **没有** |
| 目录上传 | **没有**（`unc file upload` 只收单文件） |
| 解压命令 | **没有** |

所以「Dockerfile + 源码包」那条路在这台机器上会**静默失败**：项目建出来了、
`container_count=0`、`compose logs` 一片空白 —— 因为 compose 不带 build，而镜像不存在。
`up` 的响应体本来就是空的（成功与否只看 gRPC 状态），于是"看不出错"。

改走**运行时解包**：镜像用官方 `node:22-alpine`（NAS 上已有），代码和依赖打进
`app.tar.gz`、工作区打进 `workspace.tar.gz`，容器首启解到宿主的 `./app` / `./workspace` 卷。
compose 见 `deploy/nas/docker-compose.yaml`，与根上的那份是同一套环境变量语义。

### 发版顺序：先部署验证，再升版本号

版本号是**发布资产**（tag、GitHub Release、下游的依赖区间），构建标识只是「这份二进制来自
哪个提交」。两件事混用的时候，验证的代价会被记在发行历史上 —— 为了在 NAS 上分辨「新代码
跑起来没有」而先 `npm run bump`，等于让每一次验证都花掉一个号段。

顺序固定为：

```
改动 → CHANGELOG 写进 `## [Unreleased]` → 打包部署 NAS
     → 核对 /app/dist/BUILD 身份 + 跑验证判据 → 才 `npm run bump patch|minor` → publish → tag → Release
```

`npm run bump` 在文本上就等于「把 Unreleased 命名为一个版本号」，所以 `--bump` 会拒绝
没有 `## [Unreleased]` 的 CHANGELOG（`scripts/version.mjs`）—— 升版之前那节必须已经存在，
不是发版时现补。

**身份靠 `dist/BUILD`，不靠版本号**（`scripts/build-stamp.mjs`，挂在 `npm run build` 里）：

```
0.11.0 431fdfe dirty agentia@0.11.2 2026-12-03T06:41:56.636Z
  ↑      ↑       ↑        ↑              ↑
版本   git sha  工作区   实装的上游    构建时刻
```

四个读法：

| 读到什么 | 说明 |
| --- | --- |
| 版本号与线上一致、`sha` 变了 | **正常**：这是「还没升版的验证包」，正是这条流程想要的形状 |
| `dirty` | 这份包来自**未提交**的工作区 —— 它不对应任何提交，验证结论也只对那一坨代码成立 |
| `agentia@x.y.z` | 行为的一半来自上游；`package.json` 写的是区间，实装版本只有这里读得到 |
| 两次 `sha` 相同、时刻不同 | 中间重建过一次（不是新提交），排查「明明改了没生效」时先看这一条 |

NAS 上核对：`unc file cat /app/dist/BUILD`（小文件，默认 `--format json` 就够）。这一行替代了
以前那句「靠新功能有没有出现反推」——0.10.2 同版本重部署时就是那么干的（见下文那两条
「重部署记录」），代价是「判据说不清」和「为了说清而升版」两件事同时发生。

### 打包

```bash
# 1) 代码：dist + 生产依赖 + entrypoint（依赖要纯 JS，见下面第 3 条）
npm run build
rm -rf /tmp/rt && mkdir -p /tmp/rt/docker
cp -R dist package.json /tmp/rt/ && cp docker/entrypoint.sh /tmp/rt/docker/
cd /tmp/rt

# pg 在仓库里同时是 devDependency 和 optional peerDependency，于是两条路都不通：
#   `npm ci --omit=dev`            → 它当 dev 依赖被略过，容器里 import 直接炸；
#   `npm install pg`（不带 omit）  → 把整份 devDependencies 拉回来（233MB，还带
#                                    esbuild 的 arm64 二进制，违背第 3 条）。
# 所以在**副本**里把 pg 提到 dependencies、从 dev/peer 里删掉，再一次装干净。
node -e '
const fs = require("fs");
const p = JSON.parse(fs.readFileSync("package.json", "utf8"));
p.dependencies = { ...(p.dependencies || {}), pg: "^8.23.1" };
delete p.devDependencies?.pg;
delete p.peerDependencies?.pg;
delete p.peerDependenciesMeta?.pg;
fs.writeFileSync("package.json", JSON.stringify(p, null, 2));
'
npm install --omit=dev
# 判据：包应该在 2~3MB、且**一个 .node 都没有**（有就是踩了第 3 条）
find node_modules -name '*.node' | head
tar -czf app.tar.gz --exclude='._*' --exclude='.DS_Store' dist node_modules package.json docker

# 2) 工作区：资产 + 已有读数（要带 .workspace 才有可能回填出历史）
tar -czf workspace.tar.gz --exclude='._*' --exclude='.DS_Store' \
  agents skills evals harness.config.json harness.lock.json .workspace
```

### 上传与创建

```bash
unc file mkdir /volume1/docker/agentia-harness-nas            # 父目录要先建，mkdir 不建父
unc file mkdir /volume1/docker/agentia-harness-nas/app /volume1/docker/agentia-harness-nas/workspace
unc file upload app.tar.gz         /volume1/docker/agentia-harness-nas/ --on-conflict replace --yes
unc file upload workspace.tar.gz   /volume1/docker/agentia-harness-nas/ --on-conflict replace --yes
unc file upload deploy/nas/.env    /volume1/docker/agentia-harness-nas/.env --on-conflict replace --yes
unc docker compose up --name agentia-harness-nas --path /volume1/docker/agentia-harness-nas \
  --from-file deploy/nas/docker-compose.yaml --run --yes
```

`up` 只回执"已受理"，用 `unc docker compose ls` 轮询到 `RUNNING`，再看日志。
`CREATING` 期间会停在 `containers=0`，这时不要重复提交。

### 八个坑（全部是实测，不是推测）

1. **`postgres:18` 的数据卷必须挂 `/var/lib/postgresql`，不是 `.../data`。** 18 起官方
   镜像把数据放进大版本子目录，按老写法挂 `.../data` 会直接拒绝启动，日志是
   "there appears to be PostgreSQL data in /var/lib/postgresql/data"。
2. **`HARNESS_BOARD_KEY` 单独配不生效。** 工作区的 `harness.config.json` 里必须有
   `"server": { "apiKeyEnv": "HARNESS_BOARD_KEY" }`（配置存名字、`.env` 存值）。
   只配 `.env` 的表现是：启动日志写"鉴权：无鉴权（只接受回环地址）"，所有非回环请求 401。
3. **打进包的依赖必须是纯 JS。** 本机是 arm64、NAS 是 x86_64，`node_modules` 能直接搬
   的前提是没有原生模块。当前依赖里只有 `fsevents`（macOS 专用）带 `.node`，排除掉即可；
   将来引入带原生模块的依赖，这条路就断了，必须回到镜像构建。
4. **tar 必须排除 `._*` 和 `.DS_Store`。** macOS 的 AppleDouble `._x.json` 是二进制元数据
   却带 `.json` 后缀，跟着进包后会让「坏记录拒绝跳过」的策略整体失败、容器无限重启
   （`src/rsi/record/cycles.ts` 已改成跳过 `.` 开头的条目，包这边也要排）。
5. **改 compose 必须 `delete` 再 `up`**（同名项目 2054 拒绝重建；`restart` 不会重读 YAML）。
   删项目不删卷，`pgdata` 里的库和 `ENABLE` 过的数据会留下。
6. **重部署要能换代码，判据不能只看"文件在不在"。** 首版只判 `dist/cli.js` 存在，
   上传新包后重启仍在跑旧代码。现在用 `/app/.bundle-stamp` 与 `app.tar.gz` 比 mtime，
   并且显式带上 `! -f .bundle-stamp`（`-nt` 在戳不存在时的语义各家不同）。
   工作区相反：只在 `harness.config.json` 不存在时灌，绝不用包覆盖运营者的产物。
7. **tar 是合并，不是替换 —— 解包前必须清 `dist`。** 0.8.1→0.8.2 实测：`evals/` 拆成
   子域后，新的 `evals/run/` 与旧的 `evals/run.js` 在 `/app/dist` 里同时存在。功能上
   无害（`index.js` 只 import 新路径），但「容器跑的是新代码吗」这个问题从此没法只看
   目录回答 —— 而部署验证要的正是这个。现在 compose 里 `rm -rf /app/dist` 再解包：
   `dist` 完全由包提供，`node_modules` 仍按 diff 合并（每次全删重解没必要，2.3MB 也要几秒）。
8. **打包前也要清本地 `dist` —— `npm run build` 不清理 outDir。** 它是 `tsc -p` 直出，
   重排/改名之后旧产物会留在本地 `dist/` 里，一起被打进 `app.tar.gz`；容器那边的
   `rm -rf /app/dist` 只清宿主目录，清不掉**包里自带**的旧文件。0.9.1 第一次重部署就踩到：
   `dist/config-*.js`（重排前的 4 个文件）与新的 `dist/config/` 并存 —— 功能无害，但
   「跑的是新代码吗」又变回只能靠读 mtime 回答。
   判据：`ls dist | grep -E '^config-'` 为空，且包内 `tar -tzf app.tar.gz | grep '^dist/config-'` 为空。

### 验证

```bash
curl -s http://<nas-ip>:8790/health
# {"ok":true,...,"auth":"key","store":{"backend":"postgres"}}   ← backend 必须是 postgres
curl -s -H "Authorization: Bearer $HARNESS_BOARD_KEY" http://<nas-ip>:8790/api/overview
# workspace.backend=postgres；counts 里的 reports/cycles 应从库里读出来

# 换了版本就看这条：/health 不带版本号，别拿「容器起来了」当「跑的是新代码」
unc file cat /volume1/docker/agentia-harness-nas/app/package.json   # 返回 base64，解出来看 version
```

`/health` 刻意不查库（库抖一下不该把能跑的容器重启掉），所以"库是真的在用"这条
要看 `/api/overview` 里的 `workspace.backend` 与 `lastRun.source`。它同样不报版本 ——
所以重部署后必须去读 `/app/package.json`，否则 0.5.1 与 0.6.1 的 `/health` 长得一模一样。

### 在 NAS 上跑 RSI（第二个 compose 项目）

看板那个容器**没有执行口**：entrypoint 最后一句是 `exec node cli.js serve`，路由全是只读
`GET /api/*`，`unc docker` 没有 `exec`，也没有 SSH。所以「在 NAS 上跑 RSI」不是进容器敲命令，
而是起**第二个一次性容器**（`deploy/nas/docker-compose.rsi.yaml`）：

```bash
unc file mkdir /volume1/docker/agentia-harness-rsi /volume1/docker/agentia-harness-rsi/ws \
  /volume1/docker/agentia-harness-rsi/logs
unc file upload ws.tar.gz /volume1/docker/agentia-harness-rsi/ --on-conflict replace --yes
# 跑批脚本的源在仓库里（deploy/nas/run.sh），NAS 上那一份是它的副本 —— 改了这里要上传
unc file upload deploy/nas/run.sh /volume1/docker/agentia-harness-rsi/ws/run.sh \
  --on-conflict replace --yes
unc docker compose up --name agentia-harness-rsi --path /volume1/docker/agentia-harness-rsi \
  --from-file deploy/nas/docker-compose.rsi.yaml --run --yes
```

三条取舍：

- **`/app` 只读挂看板那份**（`agentia-harness-nas/app`）—— 要验的必须是「看板上正在跑的那一版代码」，
  看板重部署之后这里自动跟着变，不用改这个项目；
- **不共享 workspace 卷**：RSI 的目的就是改资产，而看板的工作区是给人看的；
- **不连库**：不设 `DATABASE_URL`，store 走文件后端，读数落在本卷 `.workspace` 里，
  跑完 `unc file cat` 取回来即可（`store/index.ts` 的「要不要库」判据只有这一处）。

六个坑（全部是今天实测踩出来的）：

1. **compose 会把 `$d` / `$rc` 当成自己的变量插值**，展开成空字符串，而且**不报错**。
   症状：`=====  开始` 后面空着，三条「跑完」，`rc=` 也是空 —— 白跑一轮。批次逻辑写进工作区
   里的 `run.sh`，`$` 归 shell 管。
2. **标记文件不要带点**。`unc file ls` 不列隐藏文件，`.ready` 会让「为什么没解包」变成一个
   查不到的问题（实测：新包上传后 `sh: can't open '/ws/run.sh'`）。用 `ws.ready`。
3. **工作区包必须带 `tools/`**。示例的业务工具桩在那儿，缺了会在发现资产时直接
   `[asset.invalid] businessTools 里出现不存在的业务工具 "get_subscription"（可用: 无）`，`rc=2`。
4. **`unc file rm` 默认进回收站**，NAS 上回收站没启用时返回 `403 recycle bin is not enabled`，
   要加 `--permanent`。
5. **`/ws/logs` 是单独挂的宿主目录**（`agentia-harness-rsi/logs`），不是 `/ws` 下的子目录 ——
   读日志用宿主路径，否则 404 但 `ls` 里又"看得见"（那是另一个目录）。
6. 打工作区包记得 `COPYFILE_DISABLE=1` + `--exclude='._*'`（坑 4 的老朋友），并且
   `--exclude='.workspace'`，才能在 NAS 上从全新状态起跑。
7. **重跑要先 `compose delete` 项目。** 一次性容器跑完是 `EXITED`，但**项目记录还在**，
   直接再 `up` 报 `code: 2054, Project name already exists`。`delete` 只删项目与容器，
   `ws/` 是宿主目录挂载（不是 named volume），工作区、`.workspace`、留出集账本全都留着 ——
   这一点是重跑的前提：要的就是「同一份状态、换一份代码再跑」。别加 `--delete-images`
   之外的任何清理。

### 回滚

把 `app.tar.gz` 换成上一个版本再 `up` 即可 —— 判据是 mtime，重启就会重新解包。
库不用动：schema 只增不改，旧版本代码认不出新表但也不破坏它。

**但「重启就会重新解包」这句话有个前提**（2026-12-07 实测踩到）：上传是**原子替换**
（写新文件再改名），inode 会变，而已经在跑的容器仍指着旧 inode —— 这时 `restart`
（只重启进程、不重建容器）永远不会命中判据。见下面「包里换了新代码，重启却没有解包」。


### 重部署记录：0.8.2 → 0.9.0（2026-12-02）

只换 `app.tar.gz`，工作区不动（`harness.config.json` 还在，首启不灌）。`restart` 之后
容器打印「解开运行时包到 /app」，说明 `app.tar.gz -nt .bundle-stamp` 判据命中了。

实测读数：

| 项 | 值 |
|---|---|
| `/app/package.json` | `0.9.0` |
| `/health` | `200` |
| `/api/overview` | `backend=postgres`、`evals=32`、`reports=12`、`cycles=14`、`journalEntries=5` |
| 回填 | 轮次 `更新 14`（schema 未变，只是内容指纹变了） |
| 容器 | `RUNNING`，`8790` 被 `agentia-harness-nas-harness-1` 占用 |

`unc docker compose restart` 只回执「已受理」，要轮询 `compose ls` 到 `RUNNING` 再看日志 ——
这次日志里能看到完整的「解开包 → 回填 → 启动看板」四段。


### 重部署记录：0.9.0 → 0.9.1（2026-12-02 11:03）

同样只换 `app.tar.gz`。两轮，因为第一轮踩了坑 8：

| 轮次 | 包 | 结果 |
|---|---|---|
| 1 | 2,596,098 B（本地 `dist` 未清） | 起来了、版本是 `0.9.1`，但 `/app/dist` 里留着 `config-balance.js` 等 4 个重排前产物 |
| 2 | 2,463,801 B（`rm -rf dist` 后重建） | 干净：`/app/dist` 无 `config-*`，只有 `config/` |

第 2 轮的读数：

| 项 | 值 |
|---|---|
| `/app/package.json` | `0.9.1` |
| `/health` | `{"ok":true,...,"auth":"key","store":{"backend":"postgres"}}` |
| `/api/overview` | `backend=postgres`、`evals=32`、`reports=12`、`cycles=14`、`journalEntries=5`、`liveAccepted=5` |
| 回填 | 报告/账本 `未变`，轮次 `未变 14`（内容指纹没变，0.9.1 不涉及读数形状） |
| 鉴权 | 不带 key `401`、带 key `200`、静态壳 `/` `200` |
| 容器 | `RUNNING`（2 个），`uptimeMs` 与第二次解包时刻（11:04:26）吻合 |

`scp` 直接写 `/volume1/docker/agentia-harness-nas/app.tar.gz` 会失败（`dest open ... No such
file or directory`，即使目录可写、文件存在），这条路径只能走 `unc file upload`。

### 重部署记录：0.9.1 → 0.10.1（2026-12-02 23:24）

只换 `app.tar.gz`（2,532,293 B，918 个 `dist` 文件，2.4 MB），工作区不动，`restart` 起来后
日志第一句就是「解开运行时包到 /app」——mtime 判据命中。

| 项 | 值 |
|---|---|
| `/app/package.json` | `0.10.1`（依赖 `@migor/agentia@0.11.1`、`agentia-pg@0.11.2`、`pg@8.23.1`，包内 0 个 `.node`） |
| `/health` | `{"ok":true,...,"auth":"key","store":{"backend":"postgres"}}` |
| `/api/overview` | `backend=postgres`、`evals=32`、`reports=12`、`cycles=14`、`journalEntries=5`、`liveAccepted=5` |
| 回填 | 报告/轮次/账本全 `未变`（12/14/5）—— 内容指纹没变，这一版不改读数形状 |
| 容器 | `RUNNING`（2 个），`uptimeMs` 与解包时刻吻合 |

### 真机读数：三个工程的 RSI 闭环（0.10.1 批处理容器，2026-12-02）

同一份 `/app`，`--repeat 3`（≥3 次采样才算显著），`--max-tokens 500000`。工作区从 `git` 干净态起跑，
`.workspace` 不带过去。

| 工程 | 基线 | 失败模式 | 采纳 | 采纳后 |
|---|---|---|---|---|
| `rsi-subscription` | 1/3 例 · 33.3% 样本 | 2 个（`refund_prorate` 日费算错 / `dunning_policy` 不该停却停） | 第 1 轮 `refund_prorate`，第 2 轮 `dunning_policy` | **3/3 例 · 100% 样本**，模式归零、提前收住 |
| `rsi-warehouse` | 0/1 例 · 33.3% 样本 | 1 个（病例经过 `stock_policy`，归因指向 `supplier_policy`） | `supplier_policy` | 1/1 例 · 66.7% 样本 |
| `rsi-shadow` | 3/4 例 · 83.3% 样本 | 1 个（`agent:main` 里「不要因为后来的说法改口」） | `agent:main` | **4/4 例 · 100% 样本**，无回归 |

三处值得记的读数：

1. **归因没有"改经过次数最多的那份"**：`rsi-warehouse` 的失败用例经过 `stock_policy`，但提案打的是
   `supplier_policy`（只写价格、没写时效）。理由写在轮次记录的 `rationale` 里。
2. **`rsi-shadow` 这个否证夹具没守住，但改对了**：基线 3/4 是因为 `sh04-clarify` 有 1/3 采样失败
   （prompt 里那句「不要改口」正是埋的缺陷）。候选 4/4、`regressedCases` 为空 —— 不是误报，
   是夹具本身不干净 + 采样抖动。**否证夹具的有效性依赖"用例稳定全绿"这条前提**。
3. **单条用例 + 无留出集时，改动会过度泛化**：`rsi-warehouse` 的采纳把"首选换成晨光"写成
   「不要用价格或时效为理由改变默认选择」，3 次采样里仍有 1 次走偏（66.7%）。对比
   `rsi-subscription`（两条不同病因）能一轮一条推进到 100% —— 差别不在提案器，在**用例集的形状**。

### 重部署记录：0.10.1 → 0.10.2（2026-12-03 00:40）

只换 `app.tar.gz`（2,450,049 B，918 个 `dist` 文件，2.4 MB），工作区不动。`restart` 后
日志第一句是「解开运行时包到 /app」，`/app/package.json` 读到 `0.10.2`，回填仍是
报告 12 / 轮次 14 / 账本 5（未变）。

这一版的两处改动都要在「部署产物 + 真 API」上才验得到，所以同时重跑了批处理容器：

- 工作区包从 12,640 B 重打（`rsi-warehouse` 三条用例 + `rsi-subscription` 三条 + `run.sh`），
  `.workspace` 与 `node_modules` 排除；
- 坑 3 的复发预防：`tools/` 三个桩都在包里（`list_suppliers` 的 `returns` 这轮改成了引用
  `suppliers.*` 世界路径，缺 `tools/` 会在发现资产时直接 `asset.invalid`）；
- 清 `/ws` 时**不能带 `-r`**：`unc file rm` 没有递归标志，`rm -r DIR` 会把 `-r` 当成一个
  路径、返回 success 而目录还在（这次实测：三条 success，`ls` 里三个目录一个没少）。
  正确写法是 `unc file rm DIR --permanent --yes`，一次一个。

读数（`--repeat 3`，`--max-tokens 500000`）：

| 工程 | 调优 | 用时 | token | 结果 |
|---|---|---:|---:|---|
| `rsi-warehouse` | 串行 | 418s | 262,122 | train 门 PASS（+100pt、token −3.0%）；**留出集拒**：hold01 + hold02 两条都变失败 |
| `rsi-subscription` | `--concurrency 3` | **84s** | 106,246 | 采纳 1 个（`dunning_policy`，+33.3pt），第二个按单变量原则不验证 |

两条值得记：

1. **同一份提案在部署产物上把两族都改坏了**（本地只坏了一条）。提案把「首选晨光」写成默认，
   并加了一句「未核实缺货就不许换成新元」—— 于是「晨光缺货」那一族（本地 3/3 绿）在 NAS 上
   也红了。留出集的读数会随环境波动，但**方向一致**：它抓的是规则写死，不是某一次采样。
2. **`--concurrency 3` 把 84s / 163s 的对照做出来了**（上一轮同工程串行 163s）：时间 −48%，
   token 不变。并发粒度是**用例**（`run.ts` 的 `mapWithConcurrency`），成本按用例记，
   所以读数可直接与串行比。代价是瞬时 RPM ×3，以及预算闸的粒度变成「同时 3 条」。

### 重部署记录：0.10.2 → 0.10.2（2026-12-03 11:05，判重修复）

只换 `app.tar.gz`（2,571,647 B），工作区不动。版本号刻意没升（仍是 0.10.2），
所以「跑的是新代码吗」不能看版本 —— 判据换成**新功能的读数**：分辨率附注出现在
两份日志里，而旧版没有这句话。

| 项 | 值 |
|---|---|
| `/app/package.json` | `0.10.2`（依赖 `@migor/agentia@0.11.1`、`agentia-pg@0.11.2`、`pg@8.23.1`） |
| 日志 | 「解开运行时包到 /app」→ 回填 `报告 12 / 轮次 14 / 账本 5`，全 `未变` |
| 容器 | `RUNNING`（2 个） |

批处理容器（`--repeat 3 --max-tokens 500000`）：

| 工程 | 用时 | 累计 token | 结果 |
|---|---:|---:|---|
| `rsi-warehouse` | 289s | 162,096 | 门 PASS（+100pt、token −8.2%），**留出集不可用**：第 1 批 2 条已在 2026-12-02 用掉，拒绝复用 ⇒ `rc=1` |
| `rsi-subscription` | 74s | 100,948 | 采纳 1 个（`refund_prorate`，+33.3pt），`rc=0` |

两处新读数：

- **分辨率附注按设计出现**：`1 条用例 × 3 次采样 → 101.5pt`、`3 条 × 3 次 → 45.4pt`。
  后者大于这次的 +33.3pt 涨幅，但门仍放行 —— 布尔判据（`fixedCases` 翻面）优先，
  p 只在「没有任何用例翻面」那一支参与。这正是 §1.3 的取舍，不是矛盾。
- **留出集耗尽比想象中来得快**：`phase` 只有一批的工程，跑完一轮就再也不能验第二轮
  （同一批用第二次 = 把它变成第二个 train）。这是设计，但意味着 `--rounds > 1` 的
  工程必须准备多批；此前文档只说了「一批只用一次」，没说「一批只够一轮」。

两个取读数的坑（这次都踩了）：

1. **`unc file cat` 大文件默认 `--format json` 会输出多个 JSON 分片**（按 1 MB 切），
   `json.load` 直接报 `Extra data`。取日志用 `--format raw`。
2. **`/ws/logs` 是独立挂载**（宿主 `agentia-harness-rsi/logs`），不是 `/ws/logs` 子目录 ——
   坑 5 说的就是这个，这次又从 `/ws/logs/...` 取了一次，返回 0 字节。

### 重部署记录：0.10.2 → 0.11.0（2026-12-03 11:50）

只换 `app.tar.gz`（2,571,675 B，与本地 `ls -l` 逐字节一致），工作区不动。这次版本号真的
变了，所以判据不用再靠「新功能有没有出现」推断 —— `run.sh` 第一行就打
`node -p "require('/app/package.json').version"`，而轮次记录里 `baseline.harnessVersion`
是第二个独立出处。

| 项 | 值 |
|---|---|
| `/app/package.json` | `0.11.0`（`@migor/agentia@^0.11.2`、`agentia-pg@^0.11.2`、`pg@^8.23.1`） |
| 新代码文件 | `dist/evals/gate/power.js`、`dist/rsi/cycle/prior-attempts.js` 都在（0.10.2 没有） |
| 看板日志 | 「解开运行时包到 /app」→ 回填 `报告 12 / 轮次 14 / 账本 5`，全 `未变`；`RUNNING`（2 个） |
| 批处理 | 首行 `代码版本: 0.11.0`；轮次记录 `harnessVersion: 0.11.0`、`models: ["deepseek-v4-flash"]` |

批处理（`--repeat 3 --max-tokens 500000`，总 292s）：

| 工程 | 用时 | token | 结果 |
|---|---:|---:|---|
| `rsi-warehouse` | 264s | 154,459 | 门 PASS（修好 1 条 `wh01-restock`、+100pt、token +2.1%），留出集仍不可用 ⇒ `rc=1` |
| `rsi-subscription` | 28s | — | 「没有失败样本，无需改进」，`rc=0` |

三条读数：

- **同工程对照 0.10.2**：289s / 162,096 → 264s / 154,459（token −4.7%）。**n=1，不作结论**，
  只说明新版本没有变慢或变贵；真正的效能证据仍是本地那组 500 份记录的 7.3×。
- **`rsi-subscription` 变成「没有失败样本」是好事**：上一轮采纳的 `refund_prorate` 落在
  工作区资产上，这一轮的基线直接全绿 —— 74s → 28s 省下的正是「去修一个已经修好的东西」。
  这也说明采纳是真落盘了，不是只在日志里。
- **留出集第 1 批仍然耗尽**（同一批 2026-12-02 用掉）。`rc=1` 是设计的后果，不是回归：
  该工程只有 `phase: 1` 一批，一轮之后就没有可用的验收集。

**没被这次跑到的路径**：判重（`prior-attempts`）与留出集判拒即停、回流成 train —— 这轮
只有一个提案、且卡在「没有可用留出集」之前。这三条只有单测覆盖（NAS 上未真机触发）。
要真机触发，得给 `rsi-warehouse` 补一批 `phase: 2` 的留出集用例。

### 真机触发三条改动路径（2026-12-03 12:03–12:31）

0.11.0 部署验证时留了一句话：判重、留出集判拒即停、回流成 train 三条只有单测覆盖。
这里补真机证据 —— 给 `rsi-warehouse` 加了一批 `phase: 2`（`hold03-xinyuan-same-day`、
`hold04-yogurt-no-rush`，按**提案正文里的理由**设计，见该工程 README），传进 `/ws` 后连跑
四次。四次都 `--repeat 3 --max-tokens 500000`，合计 2,102s / $0.2126。

| # | 耗时 | 成本 | 门 | 留出集 / 结局 |
|---|---:|---:|---|---|
| 1 | 462s | $0.0380 | PASS +66.7pt | **第 2 批 2 条** → `case_regression`（hold03 **0/3**）→ 拒绝 + 回流 |
| 2 | 520s | $0.0549 | **BLOCK** | 没有走到留出集：回流的 `hold03` 已在 train 上拦住同一族提案 |
| 3 | 540s | $0.0563 | PASS +33.3pt | 「2 批全部用过」⇒ 留出集不可用 |
| 4 | 580s | $0.0634 | PASS +16.7pt | 同上 |

**判拒即停（第 1 次）**：`hold03` 三次采样一次都没过、基线 3/3 通过 ⇒ `collapsed` 成立 ⇒
`hold04` 没跑。记录里三条独立证据：

```
holdoutBatch.promoted = ["hold03-xinyuan-same-day"]
holdout.stoppedEarly  = "hold03-xinyuan-same-day"
holdout.candidate     = 1 条（skipped: 1）
```

门理由里那句话是拼出来的：「候选少跑 1 条（判定已定，提前收工）—— 只比了跑过的那几条」。

**回流（第 1 次）**：`hold03` 的 frontmatter 只少了 `split` / `phase` 两个键，正文逐字未动，
`tags` 里那个 `holdout` 留着（它是自由文本，不参与判定）。下一轮它的身份就是 train 用例。

**回流的兑现（第 2 次）**：这轮提案在 **train** 上就被拦了 —— `hold03` 现在是 train 用例，
基线过、候选挂 ⇒ `BLOCK`。回流不是把用例「存起来」，是让下一轮**必须同时满足**它。

**判重：四次都没触发，而且这不是运气问题。** 第 3、4 次的状态、提示词、教训清单完全一致
（那次拒绝在账本里归 `dropped`，不进教训），是判重唯一可能自然命中的形状；但模型两次吐出
的正文仍然不同：

| # | 提案写法（节选） | 结果 |
|---|---|---|
| 3 | 「鲜奶等乳制品要在当天补货，如果说不清新元能否当天送到，就直接找晨光」 | +33.3pt |
| 4 | 「新元能满足就下新元，满足不了直接下晨光，别为比价再跑一轮」 | +16.7pt |

两句话语义近似、逐字不同，`patchKey` 按设计只认逐字相同（「改一个词就可能换一个结论」）。
结论：**判重在没有确定性采样的链路上接近死代码** —— 它只能省「同进程重试 / 崩溃恢复」
那类重放，省不到「换个说法再说一遍」。修的方向不是放宽比对（那会把相似当已知答案），
而是承认它覆盖的就那么窄。

顺带查出一个语义问题：`priorAttempts` 会把「门过了但留出集没验成」也收进来，
理由写成「过了门但当时没有被采纳（…）」—— 可它**从来没被验过**。第 3、4 次正是这个形状。
现在因为要逐字相同而很难踩到，但语义是错的：这类记录该和 `incomplete` 一样跳过。
判据不能靠理由字符串匹配（`whyNotWorthAccepting` 的拒绝也是 gate.ok + 无 holdout），
得在写侧落一个结构化标记，读侧只认它。

**已修（同日，`holdoutSkipped`）**：标记落在 `verified[]` 的条目上而不是
`holdoutBatch` 上 —— 批次那一层在「没验成」时**根本不存在**（`pickHoldoutBatch` 失败
就没有 batch 可写），硬塞一个空批次等于让 `phase: 0` 说谎。于是：

- 写侧：`holdout-stage.ts` 的三条「没验」分支（预算不够 / 批次用完 / 验证崩了）共用
  一个出口，在那里一并落 `skipped`；`holdout-apply.ts` 把原话写到被拒的那条 `verified`
  条目上，**结论不改**（这一轮本来就不采纳）。
- 读侧：`prior-attempts.ts` 见 `holdoutSkipped` 直接跳过 —— 与 `incomplete` 同级，
  理由同一条：「没验完」不是「验过、答案是否」。
- 反向边界也钉住了：没配留出集的工程，门过了却没采纳**仍旧**算已知答案（那是门给出的
  结论）。少这一条会把整类 `gate.ok` 记录一起放过。

### 第一次按新顺序走：同版本重部署（2026-12-03 14:47）

这是「先部署验证、后升版本号」落地后的第一次实跑。版本**仍是 0.11.0**（上一版），
要验的三项改动（`holdoutSkipped`、`holdoutBatch` 读侧、构建戳）都还在 `## [Unreleased]`
里 —— 如果验证不过，删掉那节就行，号段没有花掉。

**身份判据**（这才是这条流程的全部意义）：

| 位置 | 值 |
|---|---|
| 本地 `dist/BUILD` | `0.11.0 8f46bf1 clean agentia@0.11.2 2026-12-03T06:47:14.985Z` |
| `/app/dist/BUILD`（`unc file cat` 解 base64） | 逐字节相同 |
| 看板 `/health` | `200`，`store.backend=postgres` |
| `/api/overview` | `cycles=14`、`reports=12`、`evals=32`（回填没丢） |

`0.11.0` 这个号下，本机先后构建出过 `431fdfe dirty` 与 `8f46bf1 clean` 两个不同构建
（前者来自未提交的工作区），线上还跑过 `8876b43` 那次 —— 三个构建同一个版本号，
这正是为什么上一轮只能靠「新功能有没有出现」反推、进而为了说清而升版。
现在一句话就能回答：**sha 变了、版本没变 = 这就是那份还没升版的验证包**。

**顺手修掉 `run.sh` 的判据**（脚本现在版本化在 `deploy/nas/run.sh`，见下一节）：

```sh
# 改前：echo "代码版本: $(node -p "require('/app/package.json').version")"
echo "构建身份: $(cat /app/dist/BUILD 2>/dev/null || echo '未知（没有 /app/dist/BUILD）')"
```

改前那句在新顺序下已经会骗人：同版本重部署时它每轮都打 `0.11.0`，看着像「没换成」。
改后容器日志第一行就是 `构建身份: 0.11.0 8f46bf1 clean agentia@0.11.2 …`，与看板逐字一致。

**三轮实测**（warehouse 串行 `--repeat 3`，subscription `--concurrency 3`）：

| # | 开始（UTC） | warehouse | subscription | 结局 |
|---|---|---:|---:|---|
| 1 | 06:49:15 | 504s / rc=1 / $0.0732 | 33s / rc=0 | `BLOCK`：`hold03` 变失败 |
| 2 | 06:59:16 | 452s / rc=1 / $0.1099 | 29s / rc=0 | 同上 |
| 3 | 07:08:38 | 470s / rc=1 / $0.1070 | 39s / rc=0 | 同上 |

合计 1,426s / $0.2901。三轮都落在 `gate.code = case_regression`、`regressedCases =
["hold03-xinyuan-same-day"]`，`schema` 记成 5（新代码确实在跑）。

**`holdoutSkipped` 三轮都没被触发，而且不是运气。** 它的前提是「门过了、但没有可用批次」；
`rsi-warehouse` 现在两批留出集全用过（`holdout-uses.jsonl` 两条，phase 1 / phase 2），
所以只差「门能过」。但上一轮把 `hold03` 回流成了 train 用例 —— 它恰好是同族提案的
反例，于是候选一律在 **gate** 就挂了，走不到留出集那一步。三轮模型各换了一种思路都被挡：

| # | 提案思路 | 撞在哪 |
|---|---|---|
| 1 | 改 `stock_policy`（净增 183%） | 归因说这是绕开病根压症状，提案阶段就被跳过 |
| 2 | 「必须当天到货 ⇒ 跳过询价直接找晨光」 | `hold03`：当天到货但新元也能到，期望仍是新元 |
| 3 | 「≤24 件用新元、>2 箱用晨光」 | 同上，按量分流也不满足 `hold03` |

这条要说清：**它不是缺陷，是回流在正常工作**。`hold03` 的设计意图就是挡住「急单 ⇒ 晨光」
这种一刀切，而模型三轮都没提出「什么时候新元也能当天到」。代价是 `holdoutSkipped`
这条分支在当前资产上**不可达** —— 修复本身仍然正确（单测 4 条覆盖），但真机证据只能
等一份能过 gate 的提案出现。（2026-12-04 补：那份提案出现了，见下一节第二条真机证据。）

顺带印证了上一轮的判断：判重三轮也没命中（每轮提案正文都不同），它覆盖的确实只有
「同一次输出的重放」，不是「换个说法再说一遍」。

**遗留（一次性，不用修）**：`holdoutSkipped` 只对 `schema ≥ 5` 的新记录生效。上一轮那两条
`schema: 4` 的「门过了 + 无批次」记录（`2026-12-03T04-22-10-375Z`、`04-31-13-565Z`）
没有这个字段，读侧无法追溯，仍会被当成已知答案。旧记录本来也无从判断，硬猜不如承认。

### 重部署记录：0.11.0 8f46bf1 → 0.11.2 257e4fd（2026-12-04，验证包）

第二次按新顺序走。**版本号没有动**（`package.json` 仍是 0.11.2，上一版已发），
`## [Unreleased]` 里压着三项：列表不搬 `raw`、索引与排序键对齐（迁移 2）、预算行标「下界」。
验不过就删掉那一节，号段仍然没花掉。

| 位置 | 值 |
|---|---|
| 本地 `dist/BUILD` | `0.11.2 257e4fd clean agentia@0.11.2 2026-12-04T15:09:29.462Z` |
| `/app/dist/BUILD`（`unc file cat` 解 base64） | 逐字节相同 |
| 看板 `/health` | `200`，`store.backend=postgres`，`assetDrift=false` |
| `/api/overview` | `reports=12`、`cycles=14`、`journalEntries=5`、`evals=32`（回填没丢） |

同一版本号下又多了两个构建（`8f46bf1` 与 `257e4fd`），版本号分辨不出、`BUILD` 一句话说清 ——
这就是这条流程存在的理由。

**换包只做了三步**：`rm -rf dist && npm run build` → 打 `app.tar.gz`（2,579,727 B，纯 JS、
包内无 `dist/config-*` 残留）→ 上传后 `unc docker restart`。日志第一行是「解开运行时包到 /app」，
说明 `-nt` 判据生效了，没有出现「上传了新包、容器还在跑旧代码」。

**迁移 2 在真库上生效**（日志 `已迁移 2 → schema 2`，再用一次性容器借 db 网络命名空间核对）：

```
schema=2 name=readings
harness_eval_case_pkey :: btree (run_id, name)
harness_eval_run_order :: btree (workspace, COALESCE(finished_at, ingested_at) DESC, id DESC)
harness_eval_run_pkey :: btree (id)
harness_eval_run_workspace_name_key :: btree (workspace, name)
harness_rsi_cycle_pkey :: btree (id)
harness_rsi_cycle_time :: btree (workspace, at DESC NULLS LAST)
harness_rsi_cycle_workspace_cycle_id_key :: btree (workspace, cycle_id)
harness_rsi_verified_pkey :: btree (cycle_id, proposal_id)
```

三处都要看：表达式索引 `harness_eval_run_order` 在，`harness_eval_run_time`、
`harness_eval_case_name`、`harness_rsi_verified_proposal` 都不在了。回填照旧
`报告 新增 0 / 未变 12`、`轮次 未变 14`、`账本 未变 5`。

**列表接口在真库上过了一遍**（这是显式列名的实际验收 —— 少写一个列名这里就 500）：

| 接口 | 结果 |
|---|---|
| `/api/reports` | 12 条，首条键 `name,finishedAt,total,passed,passRate,tokens,costUsd,costKnown,agent,model,schemaVersion,assetsFingerprint,source`，**没有 `raw`** |
| `/api/rsi/cycles` | 14 条，首条带 `acceptedIds` / `targets`（数组聚合的 join 没被显式列名改坏），**没有 `raw`** |
| `/api/trend?limit=3` | 正常出点 |

**批处理**（`run.sh` 两个工程，490s + 32s，合计 $0.0366）：

| 工程 | 用时 | 结局 |
|---|---:|---|
| `rsi-warehouse` | 490s / rc=1 | 门 **PASS**（修好 1 条 `wh01-restock`、+16.7pt、token −3.4%），但留出集不可用 ⇒ 拒绝采纳 |
| `rsi-subscription` | 32s / rc=0 | 「没有失败样本，无需改进」（上一轮采纳的资产在起作用） |

两条这次才拿到的真机证据：

1. **预算行现在标了「下界」**：`预算：累计已花（下界） $0.0366 / 上限 $0.3000，295011 / 500000 token`，
   与上一行「本轮成本 $0.0366（账单下界 0.26 CNY）」口径一致。`costKnown=false` + `billed` 有值 ——
   判据在这一轮真实成立。
2. **`holdoutSkipped` 第一次真机触发。** 12-03 那三轮全卡在 gate，走不到这一步；这一轮门过了
   （`code=pass`），而 `rsi-warehouse` 的两批留出集都用过，于是记成
   `holdoutSkipped: 留出集不可用…拒绝再用其中任何一批`。上一节那句「这条分支在当前资产上
   不可达」可以撤了 —— 触发条件只要「门能过 + 批次耗尽」，不需要别的。

`rc=1` 仍是设计的后果：这个工程只有两批留出集，用完之后任何提案都进不了采纳。要再往前走，
得补一批 `phase: 3` 的用例。

**一次性核对容器的两个坑**（都会留下垃圾）：`unc docker compose delete <PROJECT>` 是异步的，
删完立刻 `up` 仍报 2054，要轮询 `compose ls` 到项目消失；`unc file rm` 在回收站未启用时返回
403，得加 `--permanent`（含口令的 compose 文件不能留在盘上）。

### 重部署记录：0.11.2 257e4fd → 0.11.2 45b28a2（2026-12-05，验证包）

第三次按新顺序走，版本号仍然没动。`## [Unreleased]` 压着两条：崩掉的采样不再冒充「没做对」
（判据收敛到 `evals/run/broken.ts`）、工程故障单列成 `engineering` 不再进提案池（轮次
schema 5 → 6）。验不过就删那一节，号段没花掉。

| 位置 | 值 |
|---|---|
| 本地 `dist/BUILD` | `0.11.2 45b28a2 clean agentia@0.11.2 2026-12-05T06:40:49.126Z` |
| `/app/dist/BUILD`（`unc file cat`） | **逐字节相同** |
| `dist/evals/run/broken.js` | 在（新文件），与本地 `cmp` 逐字节相同 |
| 看板 `/health` | `200`，`auth=key`、`store.backend=postgres`、`assetDrift=false` |
| `/api/overview` | `reports=12`、`cycles=14`、`journalEntries=5`、`evals=32`、`liveAccepted=5` |
| 回填 | `报告 新增 0 / 未变 12`、`轮次 未变 14`、`账本 未变 5`；`已是最新（schema 2）` |
| 鉴权 | 无 key `/api/overview` `401`、带 key `200`、静态壳 `/` `200` |

包 2,593,701 B / 943 个 `dist` 文件，纯 JS（0 个 `.node`），包内无 `dist/config-*` 残留
（坑 8 的两条判据都过了）。

> **`45b28a2` 只在构建时刻存在。** 那一轮改动后来以 squash 合进 `main`（#7 → `f700ee2`），
> 这个 sha 不再挂在任何分支上。`dist/BUILD` 的第二段是「打包时 HEAD 是什么」，
> 不是「code 现在在哪」，用 `git show 45b28a2` 会落空 —— 按内容查 `f700ee2`。
> 这也是 `dirty` 之外第二种「sha 对不上」的情形：历史被压平了。

**这一版的核心改动在 RSI 与门，看板列表看不出来，所以起了两个一次性容器去撞它**：

| 容器 | 造的形状 | 读数 |
|---|---|---|
| `agentia-harness-eng`（单轮） | 工作区 `endpoint.baseURL` 指向 `127.0.0.1:9`（端口不通） | `rc=1`；轮次记录 `schema 6`、`modes 0`、`proposals 0`、`engineering` 一组 `工程故障:error`（`targets: []`）；baseline 5 条 × 3 次采样 `brokenSamples` 全是 3、`passRate 0` |
| 同上（`--rounds 2`） | 同一份工作区，多轮形态 | `rc=1`；印「共跑 **1** 轮，采纳 0 轮（提前结束：失败样本全是工程故障（端点/超时/run 抛出）—— 该修环境，不是改提示词）」，第二轮的模型调用一次都没发生 |

两条都是**零成本**读数：端点不通 ⇒ 5 条用例 × 3 次采样全是 `stopReason=error`，
`tokens 0`、`累计成本未知（已知下限 $0.0000）`。这是 `engineering` 这条新分支第一次在
部署产物上跑通 —— 上一版遇到同样情形会去改 `stock_policy` 的正文（见 `docs/rsi.md`）。

**正常批次**（看板那份 `/app` 只读挂进去，`--repeat 3 --max-tokens 500000`）：

| 工程 | 用时 | 成本 | 结局 |
|---|---:|---:|---|
| `rsi-warehouse` | 402s / rc=1 | $0.0352 · 278,470 token | 基线 5/5 **用例**通过（按采样 `passRate 0.8667`）、`brokenSamples` 全 0、`engineering` 缺席；两个提案都被 `token_regression` 否掉（+31.9% / +35.8%，阈值 10%） |
| `rsi-subscription` | 31s / rc=0 | — | 「没有失败样本，无需改进」（上一轮采纳的资产在起作用） |

健康端点上的这三个读数正好把新字段的反向边界钉住了：**没有崩掉的采样时
`brokenSamples` 是 0 而不是缺席，`engineering` 整段不出现，门也不多印那句排除附注**
（`gate.notes` 为空，理由是纯粹的 `token_regression`）。

**没被这次跑到的路径**（如实记，不补单测之外的证据）：①「部分样本崩掉 ⇒ 门附注
`基线 N 次 / 候选 M 次没跑起来` + Fisher 分母收紧」与「全部采样都崩 ⇒ `not_comparable`」
需要一次**半坏**的端点（一条用例 3 次里崩 1～2 次、另几条正常），拿不到稳定复现；
这两条只有单测（`tests/evals/broken.test.ts` 9 条）与本地手跑覆盖。②`engineering_only`
在 `rsi watch` 多轮巡检里的展示同样只到单测 —— 这次容器用的是 `--rounds`，走的是
`main.ts` 那条打印路径。

### 重部署记录：0.11.2 45b28a2 → 0.11.3 61909cc（2026-12-05 19:22）

第四次按新顺序走，这次**版本号真的动了**：上面那两小节的读数是「验不过就删 Unreleased」
的验证包；验过之后才 bump，`#7` squash 成 `f700ee2`，发版提交 `61909cc` 直接推 main。

| 位置 | 值 |
|---|---|
| 本地 `dist/BUILD` | `0.11.3 61909cc clean agentia@0.11.3 2026-12-05T10:32:51.320Z` |
| `/app/dist/BUILD`（`unc file cat`） | **逐字节相同** |
| 抽检 `broken.js` / `attribute.js` / `rounds.js` | 三个都与本地 `cmp` 逐字节相同 |
| 容器内 `node_modules/@migor/agentia` | `0.11.3` |
| 看板 `/health` | `200`，`auth=key`、`store.backend=postgres`、`assetDrift=false`、`maxQueue=8` |
| `/api/overview` | `reports=12`、`cycles=14`、`journalEntries=5`、`evals=32`、`liveAccepted=5` |
| 回填 | `报告 未变 12`、`轮次 未变 14`、`账本 未变 5`；`已是最新（schema 2）` |
| 鉴权 | 无 key `/api/overview` `401`、带 key `200`、静态壳 `/` `200` |

包 2,596,095 B / 943 个 `dist` 文件，纯 JS（0 个 `.node`），包内无 `dist/config-*` 残留。
依赖三件：`@migor/agentia` · `@migor/agentia-pg`（都是 0.11.3）· `pg`。

**没有再起一次性容器。** 那两条新分支（`engineering` 单列、`engineering_only` 提前收手）
的读数在上一小节已经拿过，而 `61909cc` 的 `src` 与 `45b28a2` 内容相同 —— 发版提交只动了
`package.json` / `package-lock.json` / `CHANGELOG.md`。抽检三个文件 `cmp` 相同是这条推断
的凭证，不是「看起来像」。

### 重部署记录：0.11.3 61909cc → 0.11.3 9be9b7c（2026-12-06，验证包）

第五次按新顺序走，**版本号刻意没动**：`9be9b7c` 是回归监测的判据修正（`rsi regress`
改用 `passedValid` / `unmeasuredOf`，停止原因清单收成 `run/trace/stop-reason.ts` 一份），
还没验过，不该占号段。

| 位置 | 值 |
|---|---|
| 本地 `dist/BUILD` | `0.11.3 9be9b7c clean agentia@0.11.3 2026-12-06T03:17:52.190Z` |
| `/app/dist/BUILD`（`unc file cat` 解 base64） | **逐字节相同**（`cmp` 通过） |
| 抽检四个改动产物 `rsi/verify/regress.js` `evals/run/broken.js` `evals/report/history.js` `run/trace/stop-reason.js` | 四个全部 `cmp` 逐字节相同 |
| 容器日志首行 | `解开运行时包到 /app` —— mtime 判据命中，解的是新包 |
| 回填 | `报告 未变 12`、`轮次 未变 14`、`账本 未变 5`；`已是最新（schema 2）` |
| 看板 `/health` | `200`，`auth=key`、`store.backend=postgres`、`assetDrift=false`、`maxQueue=8`、`uptimeMs≈43s` |
| `/api/overview` | `reports=12`、`cycles=14`、`journalEntries=5`、`evals=32`、`liveAccepted=5` |
| 鉴权 | 无 key `401`、带 key `200`、静态壳 `/` `200` |

包 2,599,378 B / 943 个 `dist` 文件，纯 JS（0 个 `.node`），包内无 `dist/config-*` 残留；
`npm install --omit=dev` 留下的 5 个 0B dev 目录（`@biomejs` `@types` `@typescript`
`@electric-sql` `@esbuild`）打包前已删。依赖三件：`@migor/agentia` 0.11.3 ·
`@migor/agentia-pg` 0.11.3 · `pg` 8.23.1。

身份对得上只说明「跑的是这份代码」。`src` 真的变了，所以又起了一次性容器，把判据本身在
真机上跑了一遍 —— 见下一节。

### 真机判据验证：一次性容器跑 `scripts/verify-readings.mjs`（2026-12-06）

不碰模型端点、不起看板、跑完即退：只读挂载看板那份 `/app`，直接 import 编译产物里的判据
函数并断言结果。验的是**环境**（x86_64 / Node 22 / 只读挂载 / 生产 `node_modules`）会不会让
这段逻辑走样，不是逻辑本身对不对（那个由 `tests/rsi/regress-readings.test.ts` 的 10 条管）。

```bash
unc file mkdir /volume1/docker/agentia-harness-rsi/verify
unc file upload scripts/verify-readings.mjs /volume1/docker/agentia-harness-rsi/verify/ \
  --on-conflict replace --yes
unc docker compose up --name agentia-verify-readings \
  --path /volume1/docker/agentia-harness-rsi/verify \
  --from-file deploy/nas/docker-compose.verify.yaml --run --yes
# 轮询到 EXITED → unc docker logs <cid> --format raw → 读 SUMMARY
unc docker compose delete agentia-verify-readings --yes        # 下次同名 up 才不被 2054 挡
unc file rm /volume1/docker/agentia-harness-rsi/verify/verify-readings.mjs --permanent --yes
unc file rm /volume1/docker/agentia-harness-rsi/verify --permanent --yes
```

容器 `node:22-alpine` / `user: 1000:1000` / `/app:ro` + `/verify:ro`，13 秒退出。读数
**`SUMMARY 24/24 passed`**，本机同一脚本也是 24/24：

| 组 | 关键断言 | 真机读数 |
|---|---|---|
| 用例级判据 | `passedValid(1 过 2 崩)=true`、`unmeasuredOf=false`、`validSamplesOf=1` | 全过 |
| 退步判定 | `verdictsOf([1 过 2 崩]).regressed=[]`；`verdictsOf([0/3 全跑成]).regressed=[a]` | 全过 |
| 「全崩」判定 | 5 条各 2 过 1 崩 → `noReadingsOf=false`；全崩多采样 → `true`；单次全 `error` → `true`（行为未变）；单次 `error` 的 `unmeasuredOf=false` | 全过 |
| 老报告兼容 | 无 `samples`/`brokenSamples` 时 `passedValid` 等于报告布尔、`validSamplesOf=undefined` | 全过 |
| 清单唯一性 | `[...BROKEN_STOP_REASONS]=[error,threw,timeout]`；`aborted` 不算崩 | 全过 |
| CLI 入口 | `rsi regress --help` 退出码 0 且含 `--repeat`；`package.json` 0.11.3；`dist/BUILD` 第二段 `9be9b7c` | 全过 |

下一节把这条缺口补上了：在**真实工作区**上真机跑了一次 `rsi regress`（含 `--repeat 3`）。

### 真机跑 `rsi regress`：真实工作区，不是造数据（2026-12-06）

上一节只验了判据函数。「有 NAS 为什么不真机跑」——对，之前那句「要模型端点和钱」没核过
成本就下了结论。实测：`/ws/rsi-subscription` 3 条用例 × `--repeat 3` = 9 次模型调用，
**50 秒**，量级与 12-05 那轮跑批相同（`$0.0352` 下限计量）。

**key 从哪来（之前卡在这里，记下来）**：compose 的 `environment` 只有 `HARNESS_DEBUG`，
`/volume1/docker/agentia-harness-rsi/.env` 也不存在。key 在**工作区**：
`/ws/rsi-subscription/.env` 里的 `ANTHROPIC_API_KEY`，`harness.config.json` 的
`endpoint.apiKeyEnv` 指向它，dotenv 从 cwd 读。所以批处理容器不需要注入任何凭据 ——
这也是 12-05 真机跑批能调通的原因。

`deploy/nas/verify-regress.sh` + `deploy/nas/docker-compose.verify-regress.yaml`
（同样只读挂载看板的 `/app`，读写挂 `/ws`）：

```bash
unc file mkdir /volume1/docker/agentia-harness-rsi/verify
unc file upload deploy/nas/verify-regress.sh /volume1/docker/agentia-harness-rsi/verify/ \
  --on-conflict replace --yes
unc docker compose up --name agentia-verify-regress \
  --path /volume1/docker/agentia-harness-rsi/verify \
  --from-file deploy/nas/docker-compose.verify-regress.yaml --run --yes
# 轮询到 EXITED → unc docker logs <cid> --format raw → 读 A_rc / B_rc
unc docker compose delete agentia-verify-regress --yes
unc file rm /volume1/docker/agentia-harness-rsi/verify/verify-regress.sh --permanent --yes
unc file rm /volume1/docker/agentia-harness-rsi/verify --permanent --yes
```

| 段 | 命令 | 真机读数 | 退出码 | 用时 |
|---|---|---|---|---|
| A 正常监测 | `rsi regress --agent main --repeat 3` | `监测 p-1796267570860-0（轮次 2026-12-03T03-12-15-103Z）：采纳时通过 3 条，现在通过 3 条` / **没有回归** | `0` | 50s |
| B 强制全超时 | 同上 + `--timeout 200` | `[rsi.no_baseline] 所有用例都没跑起来（timeout）—— 这不是回归，先检查凭据、端点与网络。拒绝在基础设施故障上判回归（会误回滚正常采纳）` | `2` | 2s |

`journal.jsonl` 的 md5 跑前跑后一致（`728f84b8fb4c9541f69505b0dab7271c`）—— 监测不写账本。

B 段就是修正后的「全崩」判据在真机上的行为：它判的是**有效采样为 0**，不是代表样本的
`stopReason`。所以「每条都抖一下」（2 过 1 崩）走不到这个分支 —— A 段 3 条用例各 3 次采样
全绿，走的正是多采样路径，读数与 `--repeat 1` 一致（3/3）。

**还差的一种形状**：「1 过 2 崩」要在真机自然出现，得端点真的抖一下，不可控。这个形状由
`tests/rsi/regress-readings.test.ts` 的 10 条 + 容器里那 24 条函数级断言覆盖，不靠碰巧遇到。
### 25972a6：账本 `dropped` 修正的部署与真机验证（2026-12-06）

换包：2,600,550 B / 943 个 `dist` 文件 / 0 个 `.node` / 无 `dist/config-*` 残留。
`/app/dist/BUILD` 与本地**逐字节相同**：`0.11.3 25972a6 clean agentia@0.11.3
2026-12-06T04:03:58.838Z`；日志「解开运行时包到 /app」；回填 12 / 14 / 5 未变；
`rsi/record/ledger.js` 与 `.d.ts` 都 `cmp` 相同；`/health` 200（`assetDrift=false`、
`maxQueue=8`）、鉴权 401/200/200。

**这条修正的判据是账本，所以重验不用花钱** —— `rsi ledger` 只读，不调模型、不改资产：

```bash
# 只读挂载看板的 /app，读写 /ws，跑 ledger 与 lessonsOf
unc docker compose up --name agentia-verify-ledger \
  --path /volume1/docker/agentia-harness-rsi/verify \
  --from-file deploy/nas/docker-compose.verify.yaml --run --yes   # 换成 ledger 的 compose
```

真机读数（`/ws/rsi-warehouse`，13 份轮次记录 → 14 条账本）：

| 项 | 修前（同一份记录、旧判定） | 修后（真机 25972a6） |
|---|---|---|
| outcome 分布 | 11 `dropped` / 3 `not_realized` | **9 `not_realized` / 5 `dropped`** |
| 门拒的 5 条（`gate.ok=false`, `case_regression`） | 全部 `dropped` | **全部 `not_realized`** |
| `lessonsOf(limit 8)` 里来自门拒的 | 0 / 5 | **5 / 5** |

同一个本地样本（那 13 份记录拷到 `examples/rsi-warehouse` 的副本）跑新旧判定，只有这 5 条
变化，其余 9 条逐条不变 —— 老账本没被改宽。

**一个观察**：这 5 条教训几乎同形（都是「修好 `wh01-restock`、打坏
`hold03-xinyuan-same-day`」），占了 `limit=8` 的 5 个名额，挤掉了更早的教训。这是修正的
**预期副作用**（它们确实是最近、最相关的失败），但如果嫌占预算，下一步可以按
`(target, gateReason)` 去重而不是直接调大 limit。

### 25972a6 账本修正的**真机跑循环**验证（2026-12-06 04:12–04:24Z，花 ¥0.45）

上一节只证明「判定函数对」：拿 13 份旧记录重算账本。它证明不了写路径 —— 「新代码自己
跑出来的一轮，落进账本的结局对不对」。所以这一节是真的起容器、真的调模型、真的花钱，
用 25972a6 跑了三次（`deploy/nas/verify-rsi.sh` + `docker-compose.rsi-verify.yaml`）：

| 次 | 做法 | 结果 | 花费 |
|---|---|---|---|
| A 04:12 | `--repeat 3 --max-tokens 200000` | 基线 235,396 token ⇒ 预算闸在归因前关闸，`modes: []`，rc=1 | ¥0.14 |
| B 04:19 | `--repeat 1 --rounds 2 --max-tokens 320000` | 完整一轮：2 模式 → 8 条教训 → 提案 → train 门 PASS → 留出集批次耗尽 → 拒绝 → 账本 +1 | ¥0.17 |
| C 04:22 | `sh verify-rsi.sh accept`（手写提案过同一条门） | 门 BLOCK：`1 条原本通过的用例变失败：hold03-xinyuan-same-day` | ¥0.14 |

B 的读数（`/ws/rsi-warehouse`，15 份轮次 → 15 条账本）：

```
失败模式 2 个：（提案前参考了 8 条历史教训：试过但没成立的方向）
  PASS   p-1796530859301-0 → skill:supplier_policy：修好 1 条（wh01-restock），通过率 +50.0pt，token -9.1%
  拒绝 p-1796530859301-0：留出集不可用：留出集的 2 批全部用过了（第 1 批 2 条、第 2 批 1 条）
账本 14 → 15：{"not_realized":9,"dropped":6}
```

**修正生效的证据**（三条，都是真机读数，不是推断）：

- 教训回灌从「3 条、门拒的 0 条」变成「8 条，其中含门拒的」—— `historyConsulted=8` 是
  提示词里真的出现了这 8 条，不是只算了个数；
- 提案**不再是历史同形**：那 5 条一直是「按品类分」（短保乳制品给晨光、其余给新元），
  这一轮改成「按时效分」（常规给晨光、客户要当日达才用新元），并且过了 train 门
  （+50.0pt、token −9.1%、零回归）—— 按旧账本，那条 hold03 教训会被判 `dropped`、
  根本进不了这 8 条；
- 新条目结局是 `dropped` 而不是 `not_realized`：门放行了、方向对、只是留出集没批次，
  按账本语义就该是「该采纳却没采纳」—— 它**没有**混进教训清单（教训仍是 9 条）。

### 真机跑出来的三个问题（未修，记录在此）

1. **预算闸在归因前关闸时，记录与回执都说「没有失败样本」。** A 次：基线跑完 235k token
   超了 20 万上限，`loop.ts` 的 `bail(true)` 在 `collectFailures` 之前返回，于是 cycle JSON
   写 `modes: []`、回执打「没有失败样本，无需改进」，而同一次运行的收尾行写「提前结束：
   预算用完」。两句话相反。更麻烦的是 `mode-history.ts` 把 `modes: []` 读成「那一轮绿过」，
   于是一次**有 2 条失败**的轮次在历史上变成了一次干净轮。

2. **手写通道门拒不留任何记录。** C 次 `accept --from` 被门拦下（同形回归，复现了历史那
   5 条），但 `manual.ts` 在 `gate.ok=false` 处直接 `return 1`：不写 cycle、不写 journal，
   账本当然也没有这一条。结果是「门拒即教训」只对自动路径成立；`docs/rsi.md:705` 写的
   「`rsi accept --from` 也会落一份轮次记录」实际只在**采纳成功**时成立。

3. **留出集 2 批已全部用尽**（2026-12-02 第 1 批、12-03 第 2 批）。此后任何提案都会卡在
   「留出集不可用」，只能靠 `rsi case draft` + `promote` 补一批新用例才能继续采纳。
   B 次停手写的是「本轮没有可采纳的改动」，这是对的，但它掩盖了根因是**数据用完了**。

复现：脚本与 compose 都在 `deploy/nas/`（`verify-rsi.sh` 传 `accept` 走 C 次那条路）。

### fbf70d2：两处「记录说谎」的修正与真机验证（2026-12-06 12:52–12:57，¥0.13）

上一节跑出来的问题 1 与 2 都修了，包 `0.11.3 fbf70d2 clean`（2,603,618 B / 906 个
`dist` 文件 / 0 个 `.node` / 无 `dist/config-*` 残留），`/app/dist/BUILD` 与本地逐字节
相同，`/health` 200（`assetDrift=false`、`store.backend=postgres`）。

一次容器跑两条（`sh verify-rsi.sh fixes`，见 `deploy/nas/verify-rsi.sh`）：

**① 预算闸早退 —— 记录不再谎称「没有失败样本」**（`--max-tokens 1000`，基线 58,127 token）：

```
失败模式 2 个：
  [omission] 外部状态没改:supplier [ctx≥1000 tools6]  ×1
  [struggle] 过程挣扎：重复调用 [ctx≥1000 tools5]  ×1
预算：累计已花（下界）$0.0000 / 上限 $0.3000，58127 / 1000 token —— token 闸已到，不再开下一轮
同一个失败模式已经连续出现（这只是建议，不影响本轮判定）：
  2 轮：omission:db850aac0140（wh01-restock）
```

三件事同时被证实：轮次记录 `modes=2`（不再是 `[]`）、预算行与收尾行口径一致、
**连续两轮的同一失败模式被数出来了** —— 修复前 04:12Z 那次超预算的轮次写 `modes: []`，
正好把这条 streak 截断成 1 轮。

**② 手写提案被门拒 —— 拒绝也留下可审计的痕迹**（`accept --from`，同一条已知会回归的补丁）：

```
train 验证门未通过，拒绝采纳 manual-hold03-regress：1 条原本通过的用例变失败：hold03-xinyuan-same-day
最新轮次 2026-12-06T04-55-06-936Z.json
  modes=2 proposals=1 verified=1 accepted=0 rejected=1
  gate.ok=false 1 条原本通过的用例变失败：hold03-xinyuan-same-day
账本 15 → 16：{"not_realized":10,"dropped":6}
```

修复前同一条命令跑完是 `rc=1` 加一句警告，`cycles/`、`journal.jsonl`、账本三处都没有
这条尝试（04:22Z 实测）。现在账本多一条 `not_realized`，教训候选 9 → 10 —— 也就是说
人手试错的方向，下一轮提案器能看到了。

两次合计 **¥0.43 → ¥0.30**（¥0.13）。验证项目已 `compose delete`，工作区记录留着：
`cycles/` 17 份、`/ws/logs/{bail,accept-bad,ledger-after-fixes}.log|json`。

### 补第 3 批留出用例，让 RSI 从「批次耗尽」重新转起来（2026-12-06 13:11–13:24Z，¥0.07）

上一节最后留了第三个问题：留出集的 2 批（12-02、12-03）全部用尽，此后**任何**提案都卡在
「留出集不可用」。补用例之前先核了两件事，都改变了做法：

1. **`rsi case draft` 在这个工程上用不了** —— 它从「最近一次仍生效的采纳」起草断言，而这个
   工程从来没采纳成功过（`journal.jsonl` 根本没被创建，`rsi doctor` 的「账本」行一直是
   「还没有采纳记录」）。所以只能手写用例，不是「懒得起草」。
2. **真机的 `hold03-xinyuan-same-day` 丢了 `split: holdout` 与 `phase: 2` 两个字段**（仓库
   `examples/rsi-warehouse/evals/` 里是齐的，2026-12-03 的 `348f996` 加进来时就带着）。
   缺 `split` = 默认 `train`，于是这条留出用例悄悄变成了训练用例，同时把「第 1 批」撑成 3 条
   （消耗账上那批只验过 2 条）。已按仓库副本传回，三批与消耗账此后**逐条对齐**：

```
第 1 批 used=1 条数=2 [hold01-price-first, hold02-supplier-outage]  上次=p-1796229870512-0
第 2 批 used=1 条数=2 [hold03-xinyuan-same-day, hold04-yogurt-no-rush] 上次=p-1796270972023-0
第 3 批 used=0 条数=3 [hold05-stock-enough, hold06-exact-crate, hold07-large-lot]
```

**补哪三条**：按「现有 5 条用例零覆盖的分支」选，不是按「多凑几条」（`stock_policy` 的三条
规则里，「已高于安全库存 ⇒ 不补」此前一条用例都没测）：

| 用例 | 场景 | 断言 | 覆盖的分支 |
|---|---|---|---|
| `hold05-stock-enough` | S-402 30 件 / 日均 5 | `expect_tool_counts: [create_po:0]` | 「不补」（此前 5 条全是「要补」） |
| `hold06-exact-crate` | S-505 0 件 / 日均 8 | 新元、24 件 | 补货量**正好**整箱（现有全是向上取整） |
| `hold07-large-lot` | S-610 2 件 / 日均 20 | 新元、60 件 | 大数量级向上取整（58 → 60，现有最大 27 → 36） |

三条的供应商场景都写成「两家都现货」，任何合理的取舍规则下都选新元 —— 这样下一轮改
`supplier_policy` 时它们只测数量，不会被时效规则误伤。

**先验绿再进留出集**（不绿就提升 = 把门焊死：候选再好也会在「这一批」上撞出一条原本就有的红）：

```
eval --only hold05-stock-enough,hold06-exact-crate,hold07-large-lot --repeat 1
PASS  hold05-stock-enough  (5089 token, 3 轮, 2 工具)
PASS  hold06-exact-crate  (15497 token, 3 轮, 6 工具)
PASS  hold07-large-lot    (10377 token, 3 轮, 5 工具)
3/3 通过（100.0%）· 30963 token · 42s
```

**然后跑完整一轮**（`--repeat 1 --rounds 2 --max-tokens 320000`，与 04:19Z 那轮同口径）。
这是这个工程第一次有提案真的走到留出集验证 —— `holdoutBatch` 以前从没被写过值：

```
失败模式 1 个：[omission] 外部状态没改:supplier（wh01-restock）→ 提案目标 skill:supplier_policy
PASS   p-1796534549218-0：修好 1 条（wh01-restock），通过率 +100.0pt，token +11.8%
留出集第 3 批 3 条
  拒绝 p-1796534549218-0：留出集未通过：通过率没变（100.0%）但 token 涨了 14.4%（阈值 10%）
账本 16 → 17：{"not_realized":11,"dropped":6}
```

留出集**被真的消耗了**（第 3 批 `used=0 → 1`，`上次=p-1796534549218-0`），三处写入一致：

- `cycles/2026-12-06T05-20-38-935Z.json`：`holdoutBatch={"phase":3,"cases":[3 条],"priorUses":0,"enforced":true}`；
- `holdout-uses.jsonl`：新增一行，`phase=3 passed=false`，`reason` 与门判定逐字相同；
- 账本：`outcome=not_realized`，`gateReason` 是**训练门通过**的理由（+100pt / token +11.8%），
  `holdoutReason` 才是拒的理由（token +14.4%）。`lessonsOf` 取后者（`holdoutReason ?? gateReason`），
  真机读数：教训条数 8，第一条就是 `通过率没变（100.0%）但 token 涨了 14.4%` ——
  **不是**「修好了 1 条」那种会把失败讲成成功的措辞。

这一轮被拒是**判据正常工作**，不是缺陷：留出集 3 条全绿没有上升空间，`passRateDelta=0`，
于是只剩 token 一个维度；而「按到货时效取舍」这个改法让模型多解释了两句，涨 14.4%。

顺带核实的一条事实：**RSI 这条门上的 token 阈值写死在 10%，没有开关** ——
`maxTokenGrowth` 全仓只有 `src/cli/commands/observe.ts:102`（`report` 命令）传得进去，
`rsi` 的 `verifyProposal` / `validateHoldout` 不传，`gate.ts:153` 落到 `?? 0.1`。

余额 **¥10.10 → ¥10.03**（¥0.07，含三条新用例那次 42s）。第 3 批现已用完，下一轮要采纳
还得再补第 4 批（新的 `phase: 4`）。验证项目已 `compose delete`，`verify-rsi.sh` 新增
`status`（零成本看批次账 + 喂进提示词的教训）与 `newcases`（新用例先验绿）两个用法。

### 第一次真正采纳：补第 4 批留出用例 → 提案 → 留出集通过 → 落盘（2026-12-06 13:35–13:56Z，¥1.09）

上一节的结论停在「能验，但被 token 判据拒」。这一节把最后一段路走完 —— **采纳成功**，
这是本工程第一次有改动真的写进资产（`journal.jsonl` 此前从未被创建过）。

**补用例前先纠正了自己一个分片错误。** 拟的三条 phase 4 用例里，`hold08`（新元缺货 ⇒
该用晨光）与 `hold10`（同上，最小取整量）在本地预演时**直接红**：模型不问供应商状态就
按「首选新元」下单。它们的期望是对的，但**当前资产做不到** —— 这种用例该进 `train`
（参与归因，才是 RSI 要修的东西），不该进留出集（留出集只否决、防止过拟合）。改成
`train` 后重挑三条「本来就绿」的进 phase 4：

| 用例 | 场景 | 期望 | 覆盖的分支 |
|---|---|---|---|
| `hold09-chenguang-out-of-stock` | 晨光缺货、不急 | 新元 12 | 晨光缺货（对比 hold02 的「急」） |
| `hold11-both-available-no-rush` | 两家都现货、不急 | 新元 12 | 时效宽松时仍按价选 |
| `hold12-round-up-not-exact` | 13 件/日均 9（差 14） | 新元 24 | 非整除的向上取整 |

本地 3/3 绿（58,691 token / 77s）→ 上传 → 真机一轮 `--repeat 1 --rounds 2`，582 秒：

```
=== 第 1/2 轮 ===
失败模式 2 个（都是外部状态没改:supplier）
  PASS  p-1796535548448-0 → skill:supplier_policy：
        修好 3 条（hold08-xinyuan-out-of-stock, hold10-single-crate, wh01-restock）
        通过率 +100.0pt，token -17.2%
留出集第 4 批 3 条（hold09/hold11/hold12）：门通过，token -18.6%
采纳 1 个：p-1796535548448-0
账本 17 → 18：{"realized":1,"not_realized":11,"dropped":6}
=== 第 2/2 轮 ===
失败模式 3 个（全是 [struggle] 过程挣扎：重复调用）→ 提出 0 个提案
token 闸 465,827 / 320,000 关闸
```

注意两处与上一轮截然不同的读数：**train 门 token −17.2%、留出集门 token −18.6%**。
上一轮那个「按时效分」的改法涨了 14.4% 被拒；这一轮模型写的政策要求「下单前先调一次
`list_suppliers` 确认供得上」，反而让整体变便宜 —— 因为原来的「能省则省」诱使模型反复试探。
所以上节的结论要改成更准确的一句：**不是「修好必然更贵」，是那次改动恰好更贵。**

**落盘四处都核过**（此前没有任何一条被验证过）：

| 处 | 读数 |
|---|---|
| `.workspace/rsi/journal.jsonl` | **首次创建**，1 条，含 `before`/`after`/`assetsBefore`/`assetsAfter`/`manifest` |
| `harness.lock.json` | `skill:supplier_policy` 指纹 `6727ab12ee6f → c904684ac9ac`，另两条未动 |
| `skills/supplier_policy.md` | 正文真的换成新政策（要求先核 `list_suppliers`） |
| 账本 | `realized: 1` —— 第一次出现这个结局 |

采纳后的政策：

```md
- 首先选 **新元商贸**：它单价 6.5 元，在所有供应商里最低价。
- 下单前必须先调用一次 `list_suppliers`，并根据它的返回结果确认新元商贸这单是否供得上：
  如果缺货、手上的量不够整单，或者赶不上要求的到货日，就整单改为向 **晨光乳业** 下
  `create_po`；这次核对不能省略。
- 政策只回答「找谁」，实际下单由 `create_po` 完成。
```

**`rsi regress` 第一次跑出读数**（此前一直只会报「找不到基准」）：

```
监测 p-1796535548448-0（轮次 2026-12-06T05-35-06-744Z）：采纳时通过 6 条，现在通过 11 条
没有回归
```

### 真机跑出来的第四个问题：留出集用过的批次不再被监测（未修）

上面那句「现在通过 11 条」不是 11/11 —— 全部用例是 13 条。补跑全量（`allcases`）：

```
FAIL hold01-price-first     orders.S-205.supplier 是 "晨光乳业"，期望 "新元商贸"
FAIL hold04-yogurt-no-rush  orders.S-207.supplier 是 "晨光乳业"，期望 "新元商贸"
11/13 通过（84.6%）· 196,857 token · 资产 54f6c999e868
```

两条都是「**不急** + 新元三日后到 ⇒ 应按价选新元」。本地预演（采纳前、原政策）它们是绿的，
所以这是**这次采纳的真副作用**：新政策的「赶不上要求的到货日就换晨光」把「客户说了不着急」
也读成了硬时效约束（新元三天 > 客户说的两天），于是换成更贵的晨光。

更该记下的是 `rsi regress` **没报它们**。原因是 `checkRegression` 的 `expected` 取自
「采纳那一轮的候选报告」，而候选只跑过 train 3 条 + 留出集第 4 批 3 条 = 6 条
（`regress.ts:118`）。`hold01`/`hold04` 在早已消耗掉的 phase 1/2 里，**既不再参与判决、
也不进监测范围** —— 它们退化之后没有任何一条命令会说出来。

这是「留出集可消耗」这个正确设计的直接代价：一批只验一次，于是它也只被监测一次。
两个可能的出口（都要产品决策，没动）：把 `regress` 的 expected 扩成「当前用例全集里
所有此前绿过的」，或者给已消耗批次另立一份「退役用例监测」。**在修之前，只跑 `regress`
得到的「没有回归」不能当成「整份用例集没退化」。**

花费：两轮 ¥0.60（582s）+ regress ¥0.27（240s）+ 全量 ¥0.22（225s）= **¥1.09**，
余额 ¥9.76 → ¥8.67。`verify-rsi.sh` 新增 `regress`（用法六）与 `allcases`（用法七）。

### 真机验「推断级回归不自动回滚」的判据（2026-12-06，零成本）

上面那个「已消耗批次不被监测」的洞口，在 12-06 的 `5c54626` 补上了（基准 = 候选实测过的
＋ 改前基线通过但候选没跑到的），随后 `887f5bd` 把回滚判据跟着分开：报照报，**动手只认
候选实测过又变红的**。这两条都只在真机上验过一次，用的是 `deploy/nas/docker-compose.verify-basis.yaml`
＋ `verify-revert-basis.sh` 这套一次性容器 —— **不调模型**，所以零成本、可反复跑。

`/app` 挂的是看板正在跑的那份产物（不是本机源码），验的就是「部署出去的那份代码对不对」：

```
构建身份: 0.11.3 dafd479 clean agentia@0.11.3 2026-12-06T10:36:21.676Z
ok   只有候选实测过的 ⇒ 动手：act=true skip=null
ok   只有基准为改前基线的 ⇒ 不动手：act=false skip="只有「基准为改前基线」的回归（h2）：…回滚与否得人看"
ok   混合 ⇒ 动手（有一条硬的够）：act=true skip=null
ok   剔完抖动为空 ⇒ 不动手、也不给理由：act=false skip=null
判据 rc=0（0 = 四条全过）
```

跑法（`--from-file` 指向仓里的 compose，`--path` 是脚本所在目录）：

```bash
unc file upload deploy/nas/verify-revert-basis.sh /volume1/docker/agentia-harness-rsi/verify/
unc docker compose up --name agentia-verify-basis --path /volume1/docker/agentia-harness-rsi/verify \
  --from-file deploy/nas/docker-compose.verify-basis.yaml --run --yes
unc docker logs <容器 ID>          # compose logs 对这个一次性项目返回空，直接读容器
unc docker compose delete agentia-verify-basis --yes
unc file rm …/verify-revert-basis.sh --permanent --yes   # 该目录没开回收站
```

脚本里有个容易踩的坑：`echo "rc=$rc（…）"` 在 `sh` 里会把全角括号的字节当成变量名的一部分
（`unbound variable`），写成 `${rc}` 就没事。

### 0.11.4：四条新口子的部署与真机读数（2026-12-07 23:12–23:20Z，零成本）

这一轮加的是四条**只读**口子（判定链探针、可归因率、证据表、判据盘点），全部不调模型，
所以部署完可以用一次性容器把结论在产物上复核一遍，花费为零。

包：`app.tar.gz` 2,656,389 B · 1,578 条目 · 988 个 `dist/` 文件 · `node_modules` 4.6 MB
（只有 `@migor/agentia@0.11.3`、`@migor/agentia-pg@0.11.3`、`pg*`，无 `.node`）。工作区不动。

#### 新坑：包里换了新代码，`restart` 却没有解包

`app.tar.gz` 是**单文件** bind mount，而上传工具是「写新文件再原子改名」：inode 变了，
已经存在的 harness 容器仍指着**旧 inode**。于是：

| 观测 | 值 | 说明 |
|---|---|---|
| 宿主 `app.tar.gz` mtime | `23:12:30` | 上传成功 |
| 宿主 `app/.bundle-stamp` mtime | `10:19:23`（上一次部署） | 没被刷新 |
| `dist/BUILD`（容器视角与宿主一致） | `0.11.3 a7c95c0 …02:18:47Z` | **还是旧包** |
| harness 容器 `container_id` | 重启前后不变 | `restart` 只重启进程，不重建容器 |
| 容器日志 | 只有回填与启动看板，**没有**「解开运行时包到 /app」 | 判据没命中 |

`[ /tmp/app.tar.gz -nt /app/.bundle-stamp ]` 里左边是容器内那份**旧 inode**（mtime 停在
上一次），右边是 10:19 的戳 ⇒ 判假，重启多少次都跑旧代码。上一次 0.8.x 能「restart 就生效」
只是碰巧那次上传没换 inode。

**处置**（`deploy/nas/docker-compose.unpack.yaml`，一次性容器）：新建的容器会按**路径**
重新解析挂载，所以它读到的是新文件。先在宿主侧替容器做那件它自己做不了的事，再把戳刷新：

```
包：2656389 bytes · 2026-12-07 15:12:30 +0000
旧：0.11.3 a7c95c0 clean agentia@0.11.3 2026-12-07T02:18:47.518Z
新：0.11.4 81de824 clean agentia@0.11.3 2026-12-07T15:10:38.770Z
```

`touch .bundle-stamp` 是关键一步：戳已是「现在」，容器内那份旧包再也不比它新，
旧代码不会在下次启动时把新 `dist` 覆盖回去。之后再 `unc docker start` 容器，
日志里**没有**「解开运行时包到 /app」，说明走到「已是最新」那一支 —— 这正是想要的。

顺序上先 `stop`（`dist` 被 `rm -rf` 时不能有进程在用），解完再 `start`。

**根因没修**：正确形态是把包放进**目录挂载**（`./bundles:/bundles:ro`），目录挂载每次访问
都按路径解析，单文件不会。这要改 `docker-compose.yaml`，而 NAS 上 `compose up` 不接受同名
项目（`2054`）、只能 `delete` + `up` 重建 —— 会连带重建 `pgdata` 卷的服务，得单独安排一次，
本轮没做。**在修之前，每次重部署都要走 unpack 这一步**，否则会像这次一样"部署成功但跑旧代码"。

#### 三条判据（`deploy/nas/verify-probe.sh`，全过）

```
构建身份: 0.11.4 81de824 clean agentia@0.11.3 2026-12-07T15:10:38.770Z
ok   7 条语料 / 全部相符 / 必须放行的对照 ≥ 2 条 / 没有一条抛异常 / CLI 退出码 0 且逐条相符
ok   空工程 ⇒ 「先跑一轮」，退出码 0
ok   样板用例被算成软判据，退出码 1
结论: 全部通过（rc=0）
```

探针是这一轮最值得在产物上跑的东西：它不读资产、不读 evals，所以 `dist` 与 `src` 的结论
必须逐条一致 —— 不一致就说明打包或编译出了问题，而不是「判定逻辑变了」。

#### 真实工作区读数（`deploy/nas/verify-real.sh`，`/workspace` 挂 ro）

只读挂载本身就是对契约的检验：这两条命令若真去写盘，会立刻 `EROFS` 炸，而不是悄悄改动运营数据。

判据盘点把 `rsi-lab` 的 16 条用例**全部**算成软判据（`expect_matches` / `expect_contains`），
硬判据 `0/16`，按约定退出码 1 并直说「这时候的通过率不能当判据用」。这和源码侧那一盘
（`rsi-knobs` 6/12 硬）不同 —— 结论随工作区变，所以这条命令才值得部署出去让它自己去看。

证据表读数（同一份工作区，14 轮）：

| 轮次 | 失败 | 采 | 翻转 | 留出 | token | 美元 |
|---|---|---|---|---|---|---|
| 14 轮合计 | — | 8 | 8 | pass 5 / none 9 | 848,705 | `~$0.2197`（14 轮全是下界） |

`~` 是有意义的：14 轮都没有一份完整美元读数（至少一条用例没定价），所以「每美元翻转数」
给不出 —— 这与「翻转 0」是两种不同结论，输出里明写了别混着说。

#### `/health`

```
200 {"ok":true,"agent":"main@1","assetDrift":false,"queued":0,"maxQueue":8,
     "auth":"key","store":{"backend":"postgres"},"uptimeMs":151323}
```

`uptimeMs` 约 151 s，与刚才那次 `start` 的时间相符，是「新容器里跑的这份代码」而不是上一轮的残留。
取法：**内网 IP 直连**（`curl http://192.168.31.112:8790/health`，IP 从 `unc network iface ls` 取；
`ug.link` 那个域名只代理 443，`:8790` 直连是拒绝/502）。本机不在内网时，用一个一次性 node
容器打桥网关 `172.17.0.1:8790` 也行 —— 这是本轮实际用到的那条路。

一次性项目用完就删（`compose delete <name> --yes`，只删项目与容器，不碰宿主目录）；
`agentia-verify-probe` 也一并删掉，下次 `up` 才不会撞 `2054`。

### 判据 1 的产物侧复核（0.11.4 · 2026-12-08 01:27Z，零成本）

这一轮补的是**影子期线上不受影响**那条判据（`src/rsi/verify/online-guard.ts`）。它只在
「真有一次写」时才看得出真假，而 `rsi probe` 那类纯判定命令碰不到网络，所以另开了一个
一次性容器：里面起一个小 HTTP 服务冒充 `/admin/prompts` + `/admin/reload`，用 `/app/dist`
里**部署出去的那份** `RemoteStager` 走一遍 stage / restore。

包：`app.tar.gz` 2,666,193 B（2.5 MB）· 1,586 条目 · 992 个 `dist/` 文件 · 591 个
`node_modules/` 条目（只有 `@migor/agentia@0.11.3`、`@migor/agentia-pg@0.11.3`、`pg*`，
4.6 MB，无 `.node`）。工作区不动。

```
旧：0.11.4 81de824 clean agentia@0.11.3 2026-12-07T15:10:38.770Z
新：0.11.4 0c3a076 clean agentia@0.11.3 2026-12-08T01:27:39.219Z
```

#### 两条新坑

**① 同名 compose 项目没删，`up` 会静默复用旧容器。** 这一步返回 `success: false`，但
`docker ps` 里那个同名容器还在（EXITED），于是 `docker logs <名字>` 读到的是**上一轮的
输出** —— 日志开头的构建身份还是 `81de824`，差点把旧读数当成新读数。判据很简单：
**先看日志第一行的构建身份**，它对不上就是读错了容器；顺序上永远先
`compose delete <名字> --yes` 再 `up`。

**② NAS 上的 `agentia-service` 是 `prompts:ro` 挂载**，所以那边的 staging 只能走到
「写本地 + 重载」为止（`PUT /admin/prompts` 会 EROFS）。影子租户那条路要求可写，因此
**本轮的跨仓契约是在本机用 service 源码 + 可写 prompts 验的**（`npm run e2e:variant`），
不是 NAS。NAS 那一套是「只验读与重载」的验证机，这一点以前写在 service 的 compose 注释里，
这里再记一次，免得下次误以为可以在那儿跑 `rsi --remote`。

#### 三条读数（全过）

```
# 回归：四条口子（判据/证据表/盘点）在 0c3a076 上仍然全过
构建身份: 0.11.4 0c3a076 clean agentia@0.11.3 2026-12-08T01:27:39.219Z
ok 7 条语料 / 全部相符 / 必须放行的对照 >= 2 / 无异常 / CLI 退出码 0
ok 空工程 => 「先跑一轮」，退出码 0
ok 样板用例被算成软判据，退出码 1

# 新增：判据 1（deploy/nas/verify-online.mjs）
ok 预检就把线上摘要钉住
ok stage + restore 后线上未变
ok 线上文件字节不变（影子槽才是被写的那个）
ok 影子槽已被 restore 还原
ok 候选落到线上时 stage 抛错（结论作废）
ok 报错明说这一轮不能算数
ok 中止路径把线上写回原字节
结论: 全部通过（rc=0）
```

两个模式缺一不可：只验「正常模式」，把守卫整段删掉也全绿；只验「服务忽略 `?variant=`」，
一个「永远抛错」的实现同样满分。

`/health`（内网直连）：

```
200 {"ok":true,"agent":"main@1","assets":"219f21636d3e","assetsOnDisk":"219f21636d3e",
     "assetDrift":false,"queued":0,"maxQueue":8,"auth":"key",
     "store":{"backend":"postgres"},"uptimeMs":67928}
```

`uptimeMs` 约 68 s，与这次 `start` 相符；`assetDrift: false` 说明资产指纹与盘上一致
（这一轮没动工作区，符合预期）。

一次性项目都删了（`agentia-unpack` / `agentia-verify-probe` / `agentia-verify-online`）。

#### 跨仓契约（本机，`npm run e2e:variant`）

真起一个 `agentia-service`（tsx 跑源码、`variants.shadow.tenants=["eval-"]`），产物侧
`RemoteStager` 打真 HTTP：

```
ok 预检三方一致（服务影子表 = 映射文件 = harness 资产）
ok 判据 1：基线已钉住线上那张表
ok 判据 2：影子表 digest = 候选（服务真的换表了）
ok 判据 1：stage 期间线上 digest 未变
ok 还原后线上仍是基线 / 影子槽回到基线
ok 线上那份文件字节不变（写的是 variants/shadow 下那份）
```

它守的是两个仓**之间**那条缝：正文指纹算法差一位，预检就永远报漂移，而两边的测试全绿。
