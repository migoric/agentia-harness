# 第三遍整体评审：质量 / 架构 / 稳定性 / 鲁棒性 / 可读性 / 目录

- 评审日期：2026-12-02
- 评审对象：`agentia-harness`，基线 `3eabab4`（`v0.10.0` 之后一格）
- 规模：`src` **209 文件 / 35,858 行**，`tests` 112 文件 / 28,091 行
- 方法：全量读关键路径 + 脚本量测（文件/函数体量、注释密度、类型逃逸、守卫覆盖面），
  逐项核对而不是凭印象；对每条结论给出可复现命令（附录）
- 与 11-21 / 11-24 / 11-28 三版的关系：那三版指出的硬问题（磁盘零校验、`schemaVersion`
  缺失、文件拆分、错误码散落）**这一版逐条复核，全部已修**。这一版讲的是修完之后**新出现**
  的那一类问题——守卫的粒度选错了代理指标。

---

## 一、总体结论

**骨架是产品级的，债在「函数」不在「文件」。而所有守卫都只看得见文件。**

三句话：

1. **能静态看到的东西，这仓守得比多数商业仓更严**。5 张依赖表逐条断言、文件白名单、
   字面量守卫、错误码穷尽表、`strict` + `exactOptionalPropertyTypes`、
   0 个 `any` / 0 个非空断言 / 0 个 `@ts-ignore` / 0 个 `TODO`。这不是「风格好」，
   是**把架构约束变成了会让 CI 变红的断言**——分层写在文档里等于没有，这仓把它写成了测试。
2. **看不见的东西，一处也没守**。`tests/architecture.test.ts` 守「单文件 ≤400 行」，
   于是 8 天里文件被拆干净了（最大 399），而**复杂度被搬进了函数**：`runCycle` 从
   11-24 那版量的 **223 行**涨到现在的 **356 行**，文件仍然是 399 行 —— 守卫是绿的。
   拆分解决的是「读一个文件要滚多久」，不是「读一个函数要理解多少件事」。
3. **错误链是断的，而且断得很安静**。`HarnessError` 有 `detail` 字段，405 处抛出里
   多处把原始异常塞了进去——**全仓没有一处读它**（`errors.ts:53` 是唯一命中）。
   CLI 顶层只打一行 message，不打印栈，也没有 `HARNESS_DEBUG` 之类的逃生口。一个跑在
   容器里、跑一夜的工具，出事时人手里只有一行字。

| 维度 | 评分 | 依据 |
|---|---|---|
| 分层与依赖方向 | **A** | `rsi` / `run` / `evals` 三张 rank 表 + 三条白名单 + 跨层禁令，全部是断言；实测无反向依赖 |
| 模块内聚 | **B+** | 文件粒度已达标（平均 171.6 行，4 个文件在 390–399）；函数粒度退步（`runCycle` 356 行、`gateCore` 219 行、`runOne` 218 行） |
| 类型与代码质量 | **A−** | 0 `any` / 0 非空断言 / 0 `@ts-ignore` / 0 空 catch / 0 `TODO`；代价是 93 处 `...(x === undefined ? {} : { x })` 样板 |
| 稳定性（并发 / 中断 / 锁） | **A−** | 原子写三件套（唯一 tmp 名 + fsync 文件 + fsync 目录）、锁三要素（pid + 心跳 + token）、停手留痕；预算是**点检查**不是连续约束 |
| 鲁棒性（坏数据 / 错误链） | **B** | 磁盘读侧已有形状校验 + `schemaVersion`（11-24 的头号问题已修）；但 `detail` 写而不读、无栈输出、无 debug 开关 |
| 可读性 | **A−** | 注释 28.2%，且写的是**事故史与代价**而不是「本函数干什么」；超长函数与样板是仅有的两处拖累 |
| 目录设计 | **A−** | 五层 + 9 个子域 + 白名单，读者可以靠路径猜职责；`cli/commands/` 少一层守卫 |
| 测试与门禁 | **A** | 1,380 条断言、行/分支/函数 93.85 / 84.47 / 93.19（门槛 87 / 79 / 88）、离线 e2e 61 条、做过变异验证 |

**综合：A−。可以作为产品基座，下一轮的债在函数粒度与错误链，不在架构。**

---

## 二、实测画像

### 2.1 规模与分布

| 层 | 行数 | 占比 | 文件 | 观察 |
|---|---:|---:|---:|---|
| `rsi/` | 14,037 | 39.1% | 81 | 闭环本体；`propose/` 一个子域 3,373 行 |
| `evals/` | 5,265 | 14.7% | 27 | 断言与回归门 |
| `cli/` | 4,134 | 11.5% | 28 | 其中 `commands/rsi/` 1,850 行 = CLI 的 45% |
| `run/` | 3,394 | 9.5% | 23 | 装配与执行 |
| `server/` | 3,255 | 9.1% | 14 | HTTP + 看板；`page/` 1,969 行是纯模板常量 |
| `store/` | 2,631 | 7.3% | 13 | 盘/库双后端 |
| `assets/` | 1,305 | 3.6% | 7 | 纯文件层，不依赖 agentia |
| 其余 | 1,837 | 5.1% | 16 | `config` / `util` / 根 |

### 2.2 关键读数

| 指标 | 值 | 读数方式 |
|---|---|---|
| 平均文件体量 | **171.6 行**（209 文件） | `wc -l` 均值 |
| 最大文件 | **399 行**（上限 400） | 同上 |
| 300+ 行文件 | 41 个（19.6%） | 同上 |
| 注释密度 | **28.2%**（10,101 / 35,858） | 注释行 / 总行 |
| `any` / 非空断言 / `@ts-ignore` / `TODO` | **0 / 0 / 0 / 0** | grep |
| 测试/源码（行） | **0.78** | 28,091 / 35,858 |
| 覆盖率（行/分支/函数） | **93.85 / 84.47 / 93.19** | `npm test` |
| 离线 e2e | **61/61** | `npm run e2e:offline` |
| 运行时依赖 | **1 个**（`@migor/agentia`） | `package.json` |

### 2.3 函数体量（最大的 top-level 定义）

> 下面是**评审时**（拆之前）的读数。同日已按 §5.2 处置，拆完的实测见 §七。

```
356 行  src/rsi/loop.ts:40              runCycle            ← 唯一 400 行以上会在文件上爆的
321 行  src/server/page/views-audit.ts:11    BOARD_VIEWS_EXTRA  （HTML 模板常量，非逻辑）
299 行  src/server/page/views-overview.ts:17 BOARD_VIEWS        （同上）
282 行  src/rsi/verify/remote.ts:90     class RemoteStager
267 行  src/run/remote/remote.ts:132    createRemoteRunner
245 行  src/rsi/propose/propose.ts:147  class LlmProposer
228 行  src/store/pg.ts:39              class PgStore
219 行  src/evals/gate/gate.ts:52       gateCore
218 行  src/evals/run/run-one.ts:59     runOne
```

888 个 top-level 定义里，9 个超过 200 行。真正需要关注的是 `runCycle`（356）、
`gateCore`（219）、`runOne`（218）这三个——它们是**判据与编排**，恰好是最需要一眼读懂的
地方。`BOARD_VIEWS_*` 是 HTML 模板，用行数衡量它没有意义。

---

## 三、逐维度

### 3.1 架构：约束是「可执行的」，这是本仓最强的资产

`tests/architecture.test.ts`（483 行）不是 lint 的补充，是**架构的编译器**。它做四类事：

1. **依赖方向**：`rsi/` 9 个子域、`run/` 5 个、`evals/` 5 个，各有一张 rank 表
   （`record`=1 … `cycle`=6）。读到更晚的阶段就红。表下面写着为什么——
   「72 个文件曾经平铺在一个目录里，改名、找文件、判断『改这处会不会波及验证』全靠
   文件名前缀」。这不是审美，是**导航成本**。
2. **目录白名单**：`rsi/` 根只许 4 个文件、`run/` 根只许 3 个、`evals/` 根只许 1 个、
   `src/` 根只许 4 个。白名单是**唯一能阻止目录重新长回去**的手段——文件数只增不减，
   除非有人为它写断言。
3. **跨层禁令**：`assets/` 不许碰 agentia、`util/` 只许碰 util、`run/` 与 `evals/`
   不许反向依赖 `rsi/`、`run/` 不许 import `evals/`、`store/` 不许碰 `server`/`cli`、
   `index.ts` 不许导出 `cli`/`server`。每条禁令的注释里都有**具体的失败史**
   （「想改评测口径时，`run/` 会跟着编译失败」）。
4. **词汇守卫**：trace 词汇（`tool.input` 等 10 个）不许在 `src/` 里写字面量，必须从
   `@migor/agentia` import；并且**取值逐字比对**——「改一个字符就是改协议」。
   这一条用的是手写扫描器（`codeLiterals`），因为它要跳过注释：正则会把注释里的举例
   算成违规，「于是下一个人只好把守卫删掉 —— 那等于没有守卫」。

**评价：A。** 这里体现的是「约束要可执行，否则它只是愿望」这句话的工程化。同规模仓库里
做到这一步的极少。

**一处覆盖缺口**（详见 §4.2）：`importsOf()` 只匹配 `from '...'`，而本仓现在有 3 处
`await import()`。守卫的注释还写着「那种写法在本仓没有」——这句话已经不成立了。

### 3.2 质量：类型系统被用到了极限，代价写得也很诚实

`tsconfig.json` 开了 `strict` + `exactOptionalPropertyTypes` + `noUncheckedIndexedAccess`
+ `noImplicitOverride` + `noFallthroughCasesInSwitch` + `verbatimModuleSyntax`。
`biome.json` 把 `noExplicitAny` 提到 error。

实测副作用：`any` 0 处、非空断言 0 处、`@ts-ignore` 0 处、空 `catch` 0 处。
在一个 35.8k 行、209 文件的仓里，这个数字不是运气，是配置逼出来的。

代价也是真实的：`exactOptionalPropertyTypes` 让「可选字段传 `undefined`」非法，于是
对象字面量必须写展开：

```ts
...(opts.signal !== undefined ? { signal: opts.signal } : {}),
```

全仓 **93 处**，分布在 31 个文件（最密的是 `evals/run/run-one.ts` 22 处）。

**评价：A−。** 这个取舍本身是对的（可空性混淆是这个项目最贵的一类 bug：把「未知成本」
当 0、把「没测」当通过），但样板密度已经影响到可读性。有一条便宜的出路见 §5.1。

### 3.3 稳定性：三个硬问题都解决了，且解法比问题更值得看

**(a) 原子写。** `atomicWrite` 的三个细节都有踩过或差点踩过的记录：tmp 名带 pid + 随机
（固定名 `.rsi-tmp` 会让两个进程共用同一个 tmp）、写完 fsync 文件本身（rename 只保证
目录项原子）、rename 之后 fsync 目录。这段注释里有一句是我见过写「为什么」写得最准的：

> 资产有 git 兜底，但 journal / cycles 没有 —— 那恰好是 RSI 唯一的审计依据。

**(b) 锁。** pid + 心跳 + 归属 token 三要素，缺一不可，且每种缺失都对应一个具体的
失败方式（pid 复用 / SIGKILL 留锁 / 迟到的 release 删掉别人的锁）。抢锁用
`O_CREAT|O_EXCL` 独占创建，「这是 POSIX 上最便宜的互斥原语」。陈旧锁改名留存
（`.stale-<ts>`）而不是删除——「事后还能查是谁卡住的」。

**(c) 停手留痕（本版新增）。** `stops.jsonl` 的四种以上理由各有各的下一步，所以 `reason`
是词表不是自由文本。两个口径写得很好：`costKnown: false` 不当 0（「读成 0 会让人以为这一夜
是免费的」）、`lastError` 记原文不记条数（「端点 401」与「用例路径写错」在盘上必须分得开，
因为处置方式正相反）。`--on-stop` 的顺序是**先落盘再外呼**，理由明确：
「外呼可能超时或被防火墙吞掉，而『停在哪』这条事实不能依赖外部世界」。

**一处真实的粒度问题（§4.3）**：预算闸在 `consider()` 里逐提案检查，但一次
`verifyWith` 内部有多处 `charge`（预检、采样、复核）。闸是**点检查**，不是连续约束——
`--max-cost 0.01` 拦不住第一次验证跑完。

**评价：A−。**

### 3.4 鲁棒性：磁盘这一侧修到位了，进程这一侧还有个洞

11-24 那版的头号结论是「磁盘数据零校验、坏一行永久卡死」。复核结果：**已修**。

- `cycles/*.json` 读侧有 `readJsonObject` + 字段级 `fail`，`schemaVersion` 缺省 0，
  并且**拒绝跳过**坏记录（「账本拒绝跳过它」）——这是对的，账本与日志的纪律不同。
- `journal.jsonl` 末行半截算 `corrupt` 计数、中间坏行跳过不抛（日志纪律）。
- 一个实战细节：`readCycles` 明确过滤 `.` 开头的文件，注释写着这条来自
  2026-11-29 的实测——容器部署把工作区打成 tar 上岛，macOS 的 `._*.json` 跟着进去，
  「坏记录拒绝跳过」的策略会让回填整体失败、容器无限重启。

**但进程这一侧的洞还在**：`HarnessError` 的 `detail` 从来不被读（见 §4.1）。
这比「完全不保留原错」更糟，因为它让人以为保留了。

**评价：B。**

### 3.5 可读性：注释写的是「为什么」和「代价」，几乎不写「是什么」

28.2% 的注释密度，但更值得注意的是**注释的品类**。抽样看到的几乎全是这几类：

- **事故史**：「真机上连续两轮都是这样」「实测：7459 token 的一轮在 ¥2.94 账户上读出的
  差值是 0」「2026-11-29 实测」。
- **被否掉的方案与理由**：「刻意不做的：跨主机探测（SSH、租约）……不假装知道它还活着」。
- **代价**：「代价是每个原子写多两次系统调用。RSI 的写入频率是『每轮几次』，不是热路径」。
- **命名的边界**：「`costKnown: false` 不当 0」「缺席 = 没走到提案那一步，与『提了但没历史
  可参考』不是一回事」。

这是**决策记录**，不是说明书。它的价值在于：下一个人改到这里时，先看到的不是「这个函数
做什么」，而是「为什么不能那样做」。

三态口径（缺席 / 空 / 有值）在这个仓里是一条显式纪律，反复出现在 `CycleReport`、
`AblateFacts`、`pending` 上。这是对的：JSON 记录里 `pending: []` 与没有 `pending` 字段
是两件事，而人读的时候最容易把它们看成同一件。

**拖累项**：93 处展开样板 + `runCycle` 356 行。

### 3.6 目录设计：路径能替代文档，这就是好目录

一个陌生人拿到这个仓，看路径就能猜职责：

```
rsi/record/    账本、轮次、锁、待判定、变更清单   ← 谁都要读，它谁都不认识
rsi/budget/    成本闸、钱袋子、余额计量            ← 只依赖根
rsi/detect/    采集与归因（确定性，不用模型）
rsi/propose/   造提案（唯一用模型的一步）
rsi/verify/    该不该采纳（门、留出集、回归、消融、远程）
rsi/accept/    落盘、采纳、回灌素材
rsi/case/      判据生成（起草 → 红绿双跑 → 提升）
rsi/code/      L2 通道：外部 diff 的验证、留痕、回滚
rsi/cycle/     一轮的编排与记录
```

这不是「分了目录」，是**把闭环的五个阶段变成了物理边界**。而且阶段顺序就是 rank 数字，
「读到小的可以往下，读到大的不行」——一句话能讲清，一条断言能守住。

`evals/` 的分法更聪明：不是按「先后」而是按**依赖方向**排序。注释专门澄清了这一点
（「`report/` 排在 `run/` 前面，是因为 `run.ts` 调用 `report/` 的 `summarize()`，
不是因为报告比运行早发生」）——这就是「表是依赖图，不是时间线」的正确说法。

**两个小缺口**：
- `cli/commands/` 没有「根只放命令」的守卫。现在它下面有 10 个文件 + 1 个 `rsi/` 子目录，
  结构是对的，但没人守着，下次有人加 `cli/commands/rsi-accept.ts` 就悄悄平铺了。
- `server/page/` 9 个文件全是 HTML 模板常量（`BOARD_VIEWS*`、`BOARD_CORE`），
  这是「把视图当数据」。它测起来便宜（覆盖率 100%），但 1,969 行模板注定还要长。

---

## 四、问题清单（按严重度）

### 4.1 【P0，静默丢信息】`HarnessError.detail` 写而不读

**证据**：

```
$ grep -rn "\.detail\b" src/ --include="*.ts" | grep -v "style.ts\|assets/"
src/errors.ts:53:    this.detail = detail;          ← 唯一赋值，没有任何读取
```

而抛出侧在认真往里塞原始异常：

```ts
// src/evals/case/load.ts:244
throw new HarnessError('eval.invalid', `${path}: expect_matches 不是合法正则: ${matches}`, e);
// src/rsi/record/journal.ts:151
throw new HarnessError('rsi.no_signal', `${path} 截掉末行之后仍然读不通……`, e);
```

全仓 405 处 `new HarnessError(...)`。CLI 顶层（`src/cli.ts:334-338`）只做：

```ts
warn(`错误: ${describeError(e)}`);
process.exitCode = isUsageError(e) ? 2 : 1;
```

`describeError` 对 `HarnessError` 返回 `[code] message`，对裸 `Error` 返回 `message`——
**栈与 `detail` 都不打印，也没有环境变量能打开**。`describeError` 的注释写着「不吞栈」，
与实现不符。

**后果**：一个 `rsi --watch` 在容器里跑一夜，第二天只看到一行
`错误: [run.failed] 用例执行失败`。原始 `TypeError` 在哪、哪一层包的、`detail` 里存的
那个异常是什么——全丢了。而这个仓的整个价值主张是「无人值守能说清为什么停」。

**修法**（两处，都很小）：

```ts
// errors.ts
export function describeError(e: unknown, deep = false): string {
  if (e instanceof HarnessError) {
    const head = `[${e.code}] ${e.message}`;
    if (!deep) return head;
    const inner = e.detail instanceof Error ? `\n  由: ${e.detail.stack ?? e.detail.message}` : '';
    return `${head}${inner}\n${e.stack ?? ''}`;
  }
  if (e instanceof Error) return deep ? (e.stack ?? e.message) : e.message;
  return String(e);
}
```

```ts
// cli.ts 顶层
const deep = process.env.HARNESS_DEBUG === '1';
warn(`错误: ${describeError(e, deep)}`);
```

顺手把 `detail` 的值统一进 `Error.cause`（`new HarnessError(code, msg, { cause })`），
这样外部工具（pino、Sentry）不需要知道本仓的约定。

### 4.2 【P1，守卫盲区】架构守卫的 import 正则漏掉动态 import

**证据**：`tests/architecture.test.ts:38` 自己写着

```
/** 只看 `from '.../index.ts'`（`import type` / 动态 import 都覆盖不到，但那种写法在本仓没有） */
```

而现在有 3 处：

```
src/cli/commands/db.ts:215:  await import('../../store/schema.js')
src/store/connect.ts:38:     await import('pg')
src/store/index.ts:121:      await import('./connect.js')
```

三处目前方向都合法，但**这恰好是最危险的位置**：`store/` 被明令不许 import `server/`/`cli/`，
一个 `await import('../server/web.js')` 就能绕过全部六条分层断言，而 CI 是绿的。

**修法**：`importsOf` 里补一条 `(?:from|import)\s*\(\s*'([^']+)'`，或者加一条更硬的断言
——「`src/` 里出现动态 import 必须在 allowlist 里」。后者更好：动态 import 在本仓没有正当
理由（`pg` 那处是可选依赖，属于 allowlist 的典型成员），把它关掉比放开它的检测更安全。

### 4.3 【P1，闸的粒度】预算是点检查，不是连续约束

**证据**：`src/rsi/loop.ts:241-269`。

```ts
if (spending.exceeded()) { budgetStopped = true; rejected.push(...); return; }  // 验证之前查一次
...
outcome = await verifyWith(opts, baseline, proposal, views.trainCases);         // 内部多处花钱
await spending.charge(outcome.candidate.costUsd, ...);                          // 花完才记
```

`verifyWith` 内部是一条完整流水线（预检、`--repeat` 采样、留出集），每一步都调模型。
闸只在**进入**这一条流水线之前判一次，于是 `--max-cost 0.01` 完全可能实际花掉 0.5。

这不是「忘了检查」——单次验证中途停会更糟（一半的样本作废、结论不可用）。问题是**口径
没写出来**：文档与 `--help` 都让人以为「上限就是上限」。

**修法**（择一，都便宜）：

1. 文档口径：`--max-cost` 是「**开下一个花钱阶段之前**的闸，单次验证可能超支，超支幅度
   上限是一次验证的成本」。在 `docs/rsi.md` 的预算段和 `--help` 里各写一句。
2. 机制口径：`verifyWith` 接受一个 `shouldContinue: () => boolean`，在采样循环里每轮问一次
   ——采样是逐条跑的，天然有中断点。

我倾向 1 + 2 的组合，但 1 是**必须**的：让人知道自己买的是什么。

### 4.4 【P2，本地陷阱】e2e 跑 `dist/`，但没有新鲜度校验

`scripts/offline-e2e.mjs:28` 固定用 `dist/cli.js`，用法注释只写「需先 `npm run build`」。
忘了 build 就**静默测旧代码并全绿**——这比报错更糟，因为它给出的是「刚改的没问题」的错觉。

CI 里没事（`npm run check` 含 build，且在同一步之后跑 e2e）。本地高频踩。

**修法**：e2e 开头比一次 mtime：

```js
const newest = Math.max(...walk('src').map(f => statSync(f).mtimeMs));
const built = statSync(CLI).mtimeMs;
if (newest > built) throw new Error('dist/ 比 src/ 旧 —— 先 npm run build（否则测的是旧代码）');
```

### 4.5 【P2，归属错位】`atomicWrite` 住在 `rsi/record/journal.ts`

9 个模块从 `journal.js` import 它，其中 `detect/evidence.ts` 只是想原子写一个索引文件，
却必须依赖「账本」这个领域模块。方向合法（`detect` rank 2 > `record` rank 1），但语义不干净：
一个通用文件原语挂在领域模块上，读者会以为它和 journal 有耦合。

**修法**：移到 `src/util/atomic.ts`。`util/` 的守卫是「只依赖 util」，`atomicWrite` 只用
`node:fs`/`node:path`/`node:crypto`，完全合法，且立刻对所有层可用（`store/fs.ts` 现在自己
写了一套类似逻辑）。

### 4.6 【P2，重复】`runCycle` 的 `bail` 手抄记录体

`src/rsi/loop.ts:124-137` 手写 6 个字段（`baseline`/`dryRun`/`costUsd`/`costKnown`/
`budget`/`shrink`），与 `cycleBody()` 重复。TS 会兜住「加了必填字段忘改」（返回类型不符
会编译失败），但三态语义（`pending` 缺席 vs 空、`ablate` 缺席 vs `{proposed:0}`）会漂。

**修法**：`bail` 内部改用 `cycleBody({ modes: [], proposals: [], ... })`，少一处字段清单。

### 4.7 【P2，命名】`accepted` 三个意思

同一个词在三层指三件事：

| 位置 | 含义 |
|---|---|
| `CycleReport.accepted: Proposal[]` | 本轮采纳的**提案** |
| `WatchReport.accepted: number` | **有推进的轮数**（`tick.accepted > 0 ? 1 : 0`） |
| `StopRecord.accepted: number` | 同上（落盘时抄的 WatchReport） |

`StopRecord` 的字段注释写了「有推进的轮数（不是总轮数）」，说明作者知道歧义。但盘上的
JSON 没有注释，读 `stops.jsonl` 的人会把它当「采纳了几条」。

**修法**：`StopRecord` / `WatchReport` 改成 `acceptedRounds`（落盘字段改名要加 `schema`
版本或只增字段——建议**只增**：新增 `acceptedRounds`，`accepted` 保留读取兼容，见 P-4 的
兼容层思路）。

---

## 五、建议（按投入产出排序）

### 5.1 用「可选字段类型 `?: T | undefined`」消掉 93 处样板（半天，纯收益）

`exactOptionalPropertyTypes` 只禁止「给 `?: T` 传 `undefined`」。如果接口把字段写成
`?: T | undefined`，就允许直接传值：

```ts
// 现在：类型 ?: string；调用点必须展开
interface Opts { readonly signal?: AbortSignal }
{ ...(opts.signal !== undefined ? { signal: opts.signal } : {}) }

// 改后：类型 ?: AbortSignal | undefined；调用点直接写
interface Opts { readonly signal?: AbortSignal | undefined }
{ signal: opts.signal }
```

这个仓**已经**在部分地方这么写了（`readonly lastError?: string | undefined`），说明做法
是被认可的，只是没有统一。

收益：93 处 → 0，31 个文件的可读性直接上一个档。代价：类型签名在定义处变长（一处 vs 93 处）。
风险：`JSON.stringify` 会丢掉 `undefined` 键，与现在的行为**完全等价**——这正是现在用展开
想要达到的效果。

注意：`CycleReport` 这类**落盘**类型要谨慎（`exactOptionalPropertyTypes` 在这里其实在守住
「缺席 vs 显式 undefined」的三态纪律），建议只在**函数入参**（`Options` / `Input`）上改，
记录类型保持原样。这条边界值得在 `AGENTS.md` 里写一句。

### 5.2 给函数体量加一条守卫（一天，收益最高）

`runCycle` 356 行是这一轮唯一的真实退化，而它恰好是**守卫管不到**的地方。

建议加一条和 400 行文件守卫同性质的断言。先量现状（top-level 定义 888 个）：

| 阈值 | 超标个数 | 说明 |
|---|---:|---|
| >120 行 | 27 | 含 3 个 class（`RemoteStager`/`LlmProposer`/`PgStore`）与 3 个 HTML 模板常量 |
| >150 行 | 21 | 剔掉 class 与模板后约 15 个真函数 |
| >200 行 | 10 | 剔掉后剩 4 个真函数：`runCycle`、`createRemoteRunner`、`gateCore`、`runOne` |
| >250 行 | 6 | 只有 `runCycle` 一个真函数，其余是 class 与模板 |

**取 200 行**：立刻可用（只需拆 4 个），且正好卡在「一屏读不完」的分界上。allowlist 只放
class 与模板常量（它们本来就该长），并要求每条 allowlist 带理由注释——与现有 `ALLOWED`
集合同一个做法。

配套：允许 allowlist（`BOARD_VIEWS_*` 这类模板常量、`MIGRATIONS` 这类数据表），
但 allowlist 要有理由注释——与现有的 `ALLOWED` 集合同一个做法。

`runCycle` 的拆法已经很清楚（它内部本来就有六段）：
`planGates()`（protect/filter/shrink/ablate 四道筛）、`verifyCandidates()`（`consider` 闭包
与两个循环）、`decideWinner()`（holdout + applyWinner）。三段各自可测，且 `consider` 现在
是个 56 行的闭包，本来就不该住在 `runCycle` 里。

### 5.3 错误链（§4.1），这是「无人值守」的最后一块

前面 P-1 解决了「为什么停」，但如果停的原因是代码 bug，现在手里只有一行 message。
`HARNESS_DEBUG=1` 打栈是**十分钟的改动**，值得在下一版进门禁之前做掉。

### 5.4 守卫盲区（§4.2 + §4.4），两条都是「守卫自己骗自己」

这两条的共同点：守卫看起来覆盖了，实际没有（动态 import / 旧的 dist）。它们的危险在于
**给出安全感的错觉**——与 `--max-cost` 在未定价模型上静默失效是同一类问题，而那个问题
这仓已经用 `blind` 停机治好了。同一个思路可以用在这两处：**不确定就红**。

---

## 六、这个仓做对的三件事（值得抄的部分）

1. **把「为什么」写进注释，把「不许」写进测试**。前者让人理解，后者让人无法绕过。
   大多数仓只有其中一个。
2. **三态口径**（缺席 / 空 / 有值）被当作一条跨模块纪律执行，而不是某个字段的局部约定。
   记录型系统里，这是最容易出错也最难事后补救的一类语义。
3. **失败路径与成功路径写得一样认真**。锁的陈旧回收、journal 的末行截断、
   `blind` 停机、`corrupt` 计数——这些代码在多数项目里是「有空再说」的部分。

---

## 附录：复现命令

```bash
# 规模
find src -name '*.ts' | wc -l                                   # 209
find src -name '*.ts' -exec cat {} + | wc -l                    # 35858
find tests -name '*.ts' -exec cat {} + | wc -l                  # 28091

# 文件体量分布
find src -name '*.ts' | xargs wc -l | sort -rn | head -20

# 注释密度
find src -name '*.ts' -exec cat {} + \
  | awk '{t++; if ($0 ~ /^[ \t]*(\/\/|\*|\/\*)/) c++} END{printf "%.1f%%\n", c*100/t}'   # 28.2%

# 类型逃逸
grep -rn ": any\b\|as any\b" src/ | wc -l                        # 0
grep -rn "@ts-ignore\|@ts-expect-error" src/ tests/ | wc -l      # 0
grep -rn "TODO\|FIXME\|HACK" src/ | wc -l                        # 0

# 可选字段样板
grep -rn "? {} : {" src/ | wc -l                                 # 93
grep -rln "? {} : {" src/ | wc -l                                # 31

# detail 是否被读
grep -rn "\.detail\b" src/ --include="*.ts" | grep -v "style.ts\|assets/"   # 只有 errors.ts:53

# 动态 import（绕过架构守卫）
grep -rn "await import(" src/ --include="*.ts"                   # 3

# 覆盖率与 e2e
npm test                                                          # 93.85 / 84.47 / 93.19
npm run e2e:offline                                               # 61/61
```

---

## 七、处置记录（同日，2026-12-02）

九条全部落地，一条没留到下一版。**没有行为退化**：`npm run check` 全绿（typecheck + lint +
1415 条断言 + build），离线 e2e 61/61，覆盖率 93.87 / 84.51 / 93.29（门槛 87 / 79 / 88）。

### 7.1 逐条

| 编号 | 处置 | 落点 | 校核方式 |
|---|---|---|---|
| 4.1 `detail` 写而不读 | `describeError(e, deep)` 深读模式 + `HARNESS_DEBUG=1` + `detail` 进 `Error.cause` | `errors.ts` / `cli.ts` | `tests/errors.test.ts` 11 条（含循环引用、6 层截断、无 detail 时不设 cause） |
| 4.2 动态 import 绕过守卫 | `importsOf` 收静态 + 动态；**另加**「动态 import 必须逐条登记」双向断言 | `tests/architecture.test.ts` | 反向验证：往 `store/connect.ts` 塞 `import('../server/web.js')` ⇒ 分层与登记两条同时红（17 pass / 2 fail），复原 20 pass |
| 4.3 预算是点检查 | `shouldContinue` 逐用例中断 + 报告 `skipped` + gate 判 `incomplete` + 口径写进 `--help`/`docs/rsi.md` | `evals/run` / `evals/gate` / `rsi/verify` | `tests/evals/budget-stop.test.ts` 3 条 + `evals.test.ts` 两条 incomplete |
| 4.4 e2e 无新鲜度校验 | `assertFresh()` 比 `src` 最新 mtime 与 `dist/cli.js` | `scripts/offline-e2e.mjs` | 实测拦住：`dist/ 比 src 旧（src 04:45:43 > dist 04:08:24）—— 先 npm run build，否则这轮测的是旧代码，而它会全绿` |
| 4.5 `atomicWrite` 归属错位 | 移到 `util/atomic.ts`，15 个文件改从这个模块取（含 `index.ts` 的再导出） | `util/atomic.ts` | 全量测试 + `tests/rsi/worker-lock.test.ts` 改导入路径 |
| 4.6 `bail` 手抄记录体 | 改走 `cycleBody({...})` 空集合形态 | `rsi/loop.ts` | `tests/rsi/*` 636 条覆盖早退路径 |
| 4.7 `accepted` 三义 | `WatchReport`/`StopRecord` 改 `acceptedRounds`；盘上**只增字段**，旧键继续写 | `rsi/cycle/watch.ts` / `record/stops.ts` | 新增「老记录只有 `accepted` 也读得动」测试 |
| 5.1 93 处可选字段样板 | 只在**函数入参**上改 `?: T \| undefined`，落盘类型不动 | 6 处样板消除（93 → 81） | `AGENTS.md` 五节新增判据：「这个对象会落盘吗？会，就用 `?: T`」 |
| 5.2 函数体量无守卫 | 加「单定义 ≤200 行」守卫 + 拆 4 个超标函数 | `tests/architecture.test.ts` | 见 7.2 |

### 7.2 拆完的实测（与 §2.3 对照）

```
拆前 → 拆后
356 → 159  runCycle            （open-cycle / plan-gates / verify-candidates / decide-winner 四段）
267 → 158  createRemoteRunner  （一次 A2A 往返的状态机搬进 run/remote/turn.ts）
219 → 137  gateCore            （分母与交集口径搬进 evals/gate/compare.ts）
218 →  13  runOne              （重试循环 → attempt.ts，结果装配 → result.ts）
```

`runCycle` 的拆法就是 §5.2 里写的那三段，另加了一个 `openCycle`（开账 / 读历史 / 跑基线
——它不含判定，只有顺序，而那个顺序有三条硬约束：先读历史再花钱、基线必须与候选同一个
runner、余额窗口开在「一轮」上）。四段各自成文件、各自可测，文件头写清为什么这一段能独立。

现在全仓超过 200 行的定义只有 3 个，全是 class，全部在 `LONG_OK` 里带理由：

```
282  RemoteStager   撤台的事务壳（stage/commit/rollback 共享同一个 #plan 状态）
243  LlmProposer    提案器的单个方法体，中间状态是 this 上的配置与校准
228  PgStore        七个读方法各 10~30 行，共享连接与参数化查询的约定
```

`rsi/loop.ts` 从 414 行降到 200 行，`runCycle` 本体 159 行 —— 碰不到 400 行文件守卫，也
碰不到新加的 200 行定义守卫。

### 7.3 三个值得记下来的判断

1. **`skipped` 只在 `> 0` 时写入**。`skipped: 0` 会让「跑完了」与「跑了一部分」在 JSON 里
   长一样 —— 这与三态纪律是同一件事，只是发生在数字上。
2. **`incomplete` 判在 `case_set_changed` 之前**。两条的下一步相反（加预算 / 重跑基线），
   判反了会让人去做错的那件事。
3. **预算的中断点是「用例边界」，不是「采样中间」**。一条用例跑一半，那半批样本与其它用例
   的口径就不再一致（`--repeat 3` 的那条只有 2 个样本），于是报告反而更不能读；而「一条
   用例的钱」是有界的。

### 7.4 拆的过程中撞到的两件事（都留了注释）

- **`shouldContinue` 写反过一次**：`() => spending.exceeded()` 是「已经超了」，而参数要的是
  「还该不该接着跑」。症状极具欺骗性 —— 28 条 RSI 测试从「采纳 1 条」变成「`0 !== 1`」，
  因为没设预算时第一条用例就被跳过，报告是 `skipped=N`，gate 判 `incomplete`，于是什么都
  采纳不了。看起来像提案器坏了。
- **`appendStop` 原来不 fsync**（见 4.7 一行的附带修复）。它自己的注释写着「容器被 OOM 杀掉
  之后第二天早上靠这一行」，而 `appendFileSync` 不保证落盘 —— 存在理由与实现互相矛盾。

### 7.5 剩下的

第一轮留下的三条（`lastError` 断链、25 条 lint warning、覆盖率门槛偏松）与两处目录缺口
在第二轮补齐，见 §八。唯一仍然故意留着的是「`LONG_OK` 与动态 import 白名单没有第二处
记录」—— 双向断言已经能防过期，清单长度在十条以内时生成一份只会多一处要同步的东西。

---

## 八、第二轮：把剩下的债补齐（同日）

第一轮把八维里最弱的「鲁棒性」从 B 拉到 A−，但留了一处**断在最后一段**的链：`HARNESS_DEBUG`
接在 CLI 顶层，而 `stops.jsonl` —— 唯一无人值守的出口 —— 仍然只写 `err.message`。这一轮
连同另外四项一起收掉。

### 8.1 干了什么

| 项 | 处置 | 校核 |
|---|---|---|
| `lastError` 断链 | 改走 `describeError`：盘上是 `[code] message`，`HARNESS_DEBUG=1` 时带原因链与栈（JSON 转义换行，仍是一行） | `tests/rsi/watch.test.ts` 新增 2 条：错误码在、原因链在、落盘不含裸换行 |
| 25 条 lint warning | 0 条：4 处非空断言改真收窄（`attribute` / `settings`×2 / `references`）、`MIN_LATIN` 从「摆设常量」接进正则构造、两个 `noUnusedVariables` 删掉、其余是未用 import 与 `useTemplate` | `biome check .` 零告警 |
| 覆盖率门槛偏松 | 87 / 79 / 88 → **93 / 83 / 92**（实际 94.10 / 84.87 / 94.36） | `npm test` 退出 0；删掉一个分支测试会红 |
| `rsi/cycle/` 无内部约束 | 加「叶子 → 组合 → 多轮」三层 rank + 「新文件必须登记」 | 反向验证：让 `apply-winner` 反向 import `decide-winner` ⇒ 该条红，复原即绿 |
| `cli/commands/` 无约束 | 加「无孤儿文件」（判据是被 `src/` 里任何文件 import） | 反向验证：塞一个 `zzz-orphan.ts` ⇒ 该条红 |
| 文件贴着 400 行 | `server/web.ts` 394 → **337**（HTTP 写回与查询参数搬进 `server/reply.ts`）；`rsi/case/draft.ts` 399 → **354**（五道判别力关搬进 `case/draft-vet.ts`） | 全量 1420 条断言 + e2e 61/61 |

现在**没有文件在 390 行以上**（最大 `rsi/propose/propose.ts` 389），离守卫最近的一档从
「6 行」变成「11 行」。

### 8.2 决定不拆的：12 个 150–200 行的定义

拆完 `draftOne`（194 → 155，`draft-vet.ts` 单独可测）之后，剩下的都在 200 以内，分两类：

- **多方法的 class**：`A2AClient` 193 / `FileStore` 185 / `Runner` 184 / `Budget` 152。
  行数是 N 个小方法之和，拆开只多一层转发 —— 读者要跳三次才看完一条路径，比读一个 185 行
  的类更累。判据应该是「一个方法能不能一屏读完」，不是「一个类」。
- **编排函数**：`watchCommand` 175 / `parseCase` 170 / `runCycle` 159 /
  `createRemoteRunner` 158。这些的剩余减法只有「把注释搬走」，属于假拆分。

这条边界写进了 `AGENTS.md` 五节，附一句可操作的判据：**拆出来的那半段能不能单独读懂、
单独测？** 不能，就别拆。

### 8.3 顺手修的一处「注释与实现不符」

`rsi/propose/region.ts` 的 `MIN_LATIN = 4` 是个**没人读的常量**，而「英文 4 字起」这条
规矩其实硬编码在下一条正则的 `{3,}` 里。改成正则由常量构造（`{${MIN_LATIN - 1},}`）——
注释说的和代码做的是同一件事，改下界时不会漏掉第二处。

### 8.4 门禁

```
npm run check          # typecheck + lint + 1420 断言 + build，退出 0
覆盖率                 94.10 / 84.87 / 94.36（门槛 93 / 83 / 92）
npm run e2e:offline    # 61/61
架构守卫               23 条（新增 3 条：cycle 三层 / cycle 登记 / commands 无孤儿）
```
