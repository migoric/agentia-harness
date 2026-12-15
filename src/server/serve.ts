import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { ModelClient } from '@migor/agentia';
import { discoverAssets } from '../assets/discover.js';
import type { AssetSet } from '../assets/types.js';
import type { HarnessConfig } from '../config/index.js';
import { HarnessError } from '../errors.js';
import { createRunner, type Runner, type RunOutcome } from '../run/runner.js';
import { openReadStore, type ReadStore } from '../store/index.js';
import { fingerprintOnDisk } from '../store/read/workspace.js';
import { combineAbort } from '../util/abort.js';
import { listPending } from './control/approvals.js';
import { type Auth, createAuth } from './control/auth.js';
import { handleControlRoute } from './control/dispatch.js';
import { createJobManager, type JobManager } from './control/jobs.js';
import { createLoopManager } from './control/loop.js';
import { createJobStepsFactory } from './control/loop-steps.js';
import type { LoopManager } from './control/loop-types.js';
import type { ControlRuntime } from './control/runtime.js';
import { json, logInternal, readJson, statusOf, TIMED_OUT } from './http.js';
import { handleReadRoute, type LastRun, type ReadRuntime } from './web.js';

/**
 * HTTP 面：**执行入口 + 只读看板**。
 *
 * ```
 * POST /v1/run    { "task": "..." }  →  { text, ok, stopReason, tokens, costUsd, durationMs, traceId, skills }
 * GET  /health                       →  { ok, agent, assets, uptimeMs, queued, maxQueue, auth }
 * GET  /                             →  只读看板（静态壳）
 * GET  /openapi.json                 →  路由表自描述
 * GET  /api/*                        →  报告 / 轮次 / 账本 / worker / 进度（见 `routes.ts`）
 * ```
 *
 * 只读面是 2026-11-28 按 D9 补上的：**web 只读，写权限留在 CLI 与常驻 worker 里**。
 * 完整的路由清单在 `routes.ts`（单一来源），实现分居 `web.ts`（read）与本文件（core）。
 *
 * `/run` 与 `/v1/health` 是**旧路径别名**（版本前缀加进来之前只有这两个字符串，
 * 已有人在用）。新调用方写 `/v1/run` —— 有一天要破坏性改协议时，那是唯一能靠
 * 前缀分辨「老调用方」的地方。
 *
 * 六条硬规矩（都不是「以后再说」的事）：
 *
 * 1. **串行执行**。一个进程同时跑多个任务会让成本归因互相污染，而成本归因是 RSI
 *    的输入。要并发就起多个进程（每个有独立 workspace）。
 * 2. **队列有上限**。串行 + 无限队列 = 请求照收、延迟无限增长，调用方拿到的是
 *    「等了十分钟然后超时」而不是「现在别来」。超限返回 429 + `retry-after`。
 * 3. **请求体有上限**。没有上限的 JSON 解析 = 一个 curl 就能把进程打死。
 * 4. **单请求有超时**。超时按失败返回，但 trace 会留下完整记录 —— 那正是事后查
 *    「为什么这个请求超时」的唯一证据。
 * 5. **默认不对外**。没配 `server.apiKeyEnv` 时只服务回环地址；配了就必须带
 *    `authorization: Bearer <key>`。配了环境变量却是空的，启动直接失败 —— 把
 *    「空 key」当成「不用鉴权」是这类闸最典型的静默失效。
 * 6. **关闭是优雅的**：先停止接新请求（503），再等在飞的那一个跑完。直接 exit
 *    会让正在写的 trace 缺收尾 span。
 */
export interface ServerOptions {
  readonly config: HarnessConfig;
  readonly assets: AssetSet;
  readonly agent?: string | undefined;
  readonly port: number;
  readonly host?: string | undefined;
  /** 单请求超时（毫秒），缺省 10 分钟 */
  readonly timeoutMs?: number | undefined;
  /** 请求体上限（字节），缺省 1 MiB */
  readonly maxBodyBytes?: number | undefined;
  /**
   * 鉴权 key 的**环境变量名**（来自 `server.apiKeyEnv`）。不给 = 只服务回环地址。
   *
   * 用环境变量名而不是值：`ServerOptions` 会被日志、测试夹具、调试器打印，
   * 而 key 出现在任何一处都算泄漏。
   */
  readonly apiKeyEnv?: string | undefined;
  /** 队列上限（含正在跑的那一个），缺省 8 */
  readonly maxQueue?: number | undefined;
  /**
   * 注入模型客户端（测试与重放用）；不传走真实模型。
   *
   * 有这个口子不是为了「让部署更灵活」，是为了**HTTP 面能被测**：没有它，
   * `/run` 的正常路径只能在有 API 凭据时验证，而「串行闸真的在生效吗」这类问题
   * 恰恰只能在并发两个请求时看出来。
   */
  readonly client?: ModelClient | undefined;
}

export interface RunningServer {
  readonly port: number;
  close(): Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_MAX_BODY = 1024 * 1024;
const DEFAULT_MAX_QUEUE = 8;

/** 一个端点两个名字：带版本前缀的是对外契约，不带的是历史别名 */
const RUN_PATHS: ReadonlySet<string> = new Set(['/run', '/v1/run']);
const HEALTH_PATHS: ReadonlySet<string> = new Set(['/health', '/v1/health']);

export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  const discover = (): AssetSet =>
    discoverAssets({
      skills: opts.config.skillsDir,
      agents: opts.config.agentsDir,
      tools: opts.config.toolsDir,
    });
  // 进程内的资产快照可以刷新：web 审批/保存资产之后不该还跑旧正文（drift 会一直亮）
  const state: { assets: AssetSet; runner: Runner } = {
    assets: opts.assets,
    runner: createRunner(opts.config, opts.assets, opts.agent, true),
  };
  const refreshAssets = (): AssetSet => {
    state.assets = discover();
    state.runner = createRunner(opts.config, state.assets, opts.agent, true);
    return state.assets;
  };
  /**
   * 读数层在**启动时**决定，失败就拒绝启动。
   *
   * 不做"连不上库就退回文件"：库连不上时文件目录通常也是空的（数据在库里），
   * 退回文件会造出一块**看起来正常、其实空着**的看板。容器编排对"启动失败"
   * 有成熟的处理（重启、告警、回滚），对"起来了但数据不对"没有。
   */
  const opened = await openReadStore(opts.config);
  const startedAt = Date.now();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBody = opts.maxBodyBytes ?? DEFAULT_MAX_BODY;
  const maxQueue = opts.maxQueue ?? DEFAULT_MAX_QUEUE;
  // 多用户（server.users）与旧单 key（opts.apiKeyEnv / server.apiKeyEnv）都在这里解析；
  // 配了却读不到 token 直接抛 —— 空 key 被当成「不用鉴权」比没配更危险。
  const auth = createAuth(opts.config, opts.apiKeyEnv);

  let closing = false;
  let pending = 0;
  /**
   * 只读看板要的两个读数放在同一个可变对象里（`/api/progress` 要同一刻的快照，
   * 分开取会出现「running=true 但 lastRun 已经是刚才那次」的自相矛盾）。
   */
  const stats: { running: number; last: LastRun | null } = { running: 0, last: null };
  /** 串行链：一次只有一个 run 在跑（见文件头第 1 条） */
  let chain: Promise<unknown> = Promise.resolve();
  const queue = <T>(fn: () => Promise<T>): Promise<T> => {
    pending++;
    const next = chain.then(fn, fn);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next.finally(() => {
      pending--;
    });
  };
  const jobs = createJobManager({
    config: opts.config,
    freshAssets: discover,
    ...(opts.client !== undefined ? { client: opts.client } : {}),
    ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
    maxQueue,
    queued: () => pending,
    enqueue: queue,
  });
  // 在线闭环：每一段仍是 jobs 里的 eval / rsi（同一条队列与工作区锁）；这里只做编排
  const loop = createLoopManager({
    config: opts.config,
    steps: createJobStepsFactory(jobs),
    listPending: () => listPending(opts.config).records.map((r) => r.id),
    onChanged: () => {
      refreshAssets();
    },
  });
  const server = createServer((req, res) => {
    void handle(req, res, {
      state,
      auth,
      jobs,
      loop,
      refreshAssets,
      config: opts.config,
      store: opened.store,
      ...(opts.client !== undefined ? { client: opts.client } : {}),
      startedAt,
      timeoutMs,
      maxBody,
      maxQueue,
      stats,
      isClosing: () => closing,
      queued: () => pending,
      queue,
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host ?? '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : opts.port;
  return {
    port,
    close: async () => {
      closing = true;
      await new Promise<void>((resolve, reject) => {
        server.close((e) => (e === undefined || e === null ? resolve() : reject(e)));
        // Node 20 起 close() 会顺带关掉空闲连接；显式调一次兼容旧版本
        server.closeIdleConnections();
      });
      await loop.close(); // 在线闭环：中止等待/当前步骤并记 server_closed
      await chain; // 等在飞的那个请求收尾，trace 才不缺尾
      await opened.close(); // 连接池要显式关，否则容器重启时 PG 会攒下一堆僵尸连接
    },
  };
}

interface HandlerCtx {
  /** 可刷新的进程快照：`/v1/run` 用 runner，看板/健康检查用 assets */
  readonly state: { assets: AssetSet; runner: Runner };
  readonly auth: Auth;
  readonly jobs: JobManager;
  readonly loop: LoopManager;
  refreshAssets(): AssetSet;
  /** 健康检查要现读磁盘指纹（见 `/health` 的 `assetDrift`） */
  readonly config: HarnessConfig;
  /** 读数层（文件或 Postgres） */
  readonly store: ReadStore;
  readonly client?: ModelClient | undefined;
  readonly startedAt: number;
  readonly timeoutMs: number;
  readonly maxBody: number;
  readonly maxQueue: number;
  /** 只读看板读的实时状态（见 `startServer` 里的注释） */
  readonly stats: { running: number; last: LastRun | null };
  isClosing(): boolean;
  /** 当前排队 + 在飞的请求数（健康检查里给运维看，也用来确认串行闸真的在生效） */
  queued(): number;
  queue<T>(fn: () => Promise<T>): Promise<T>;
}

async function handle(req: IncomingMessage, res: ServerResponse, c: HandlerCtx): Promise<void> {
  const url = req.url ?? '/';
  try {
    if (c.isClosing()) {
      return json(res, 503, { error: '服务正在关闭，不再接受新请求' });
    }
    // 只读看板与只读 API（`/`、`/openapi.json`、`/api/*`）。放在 health 之前：
    // 它们按路由表匹配，不相干的路径会立刻返回 false，不会截走 `/v1/run`。
    if (await handleReadRoute(req, res, url, readRuntime(c))) return;
    if (await handleControlRoute(req, res, url, controlRuntime(c))) return;
    if (req.method === 'GET' && HEALTH_PATHS.has(url)) {
      // 服务的 runner 用的是**启动时**的资产快照。RSI 采纳之后磁盘变了而进程没变，
      // 探针若只报快照指纹，运维看到的是一台「资产是新的」的旧进程。现读一次磁盘，
      // 把漂移说出来（`null` = 读不动，例如资产文件坏了 —— 那也要能看见）。
      const onDisk = fingerprintOnDisk(c.config);
      return json(res, 200, {
        ok: true,
        agent: `${c.state.runner.agent.name}@${c.state.runner.agent.version}`,
        assets: c.state.assets.fingerprint,
        assetsOnDisk: onDisk,
        assetDrift: onDisk === null ? null : onDisk !== c.state.assets.fingerprint,
        uptimeMs: Date.now() - c.startedAt,
        queued: c.queued(),
        maxQueue: c.maxQueue,
        // 运维要能一眼看出这台机器是「谁都能调」还是「必须带 key」
        auth: c.auth.enabled ? 'key' : 'loopback',
        // 读数后端。刻意**不在这里查库**：健康检查要"进程活着"而不是"依赖都活着"，
        // 否则 PG 一抖，编排会把一个本来还能跑 `/v1/run` 的容器重启掉
        store: { backend: c.store.backend },
      });
    }
    if (RUN_PATHS.has(url) && req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      return json(res, 405, { error: `${url} 只接受 POST（收到 ${req.method ?? '未知'}）` });
    }
    if (req.method === 'POST' && RUN_PATHS.has(url)) {
      // 鉴权在**读请求体之前**：没凭据的连接不该有机会占内存
      if (c.auth.identify(req) === null) {
        res.setHeader('www-authenticate', 'Bearer');
        return json(res, 401, {
          error: !c.auth.enabled
            ? '只接受回环地址的请求：对外监听请在配置里写 server.apiKeyEnv 并带 Bearer key'
            : '需要 authorization: Bearer <key>',
          code: 'run.unauthorized',
        });
      }
      const body = await readJson(req, c.maxBody);
      const task = typeof body.task === 'string' ? body.task : '';
      if (task.trim() === '') {
        return json(res, 400, { error: 'body 需要非空的 "task" 字段' });
      }
      // 容量检查与入队在同一个 tick 里完成（中间没有 await），并发下不会超卖
      if (c.queued() >= c.maxQueue) {
        res.setHeader('retry-after', '1');
        return json(res, 429, {
          error: `队列已满（上限 ${c.maxQueue} 个，含正在执行的）`,
          code: 'run.queue_full',
        });
      }
      // 超时**从真正开始执行的那一 tick 起算**，不含排队时间。此前 gate 在入队前
      // 创建：队列深度 8 × 单任务最长 10 分钟时，一个请求完全可能「还没开始跑就超时」，
      // 而调用方看到的 504 会被读成「模型太慢」。
      //
      // 超时仍必须由这里兑现（race），不能只靠把 signal 传下去 —— 见 util/abort.ts。
      const work = c.queue(async (): Promise<RunOutcome | typeof TIMED_OUT> => {
        const gate = combineAbort(undefined, c.timeoutMs);
        c.stats.running += 1;
        try {
          const run = c.state.runner.run(task, {
            signal: gate.signal,
            ...(c.client !== undefined ? { client: c.client } : {}),
          });
          run.catch(() => undefined); // 超时后它仍可能 reject，别让它变成 unhandled
          return await Promise.race([run, gate.expired]);
        } catch (e) {
          if (gate.timedOut()) return TIMED_OUT;
          throw e;
        } finally {
          c.stats.running -= 1;
          gate.dispose();
        }
      });
      {
        const out = await work;
        if (out === TIMED_OUT) {
          c.stats.last = {
            at: new Date().toISOString(),
            ok: false,
            durationMs: c.timeoutMs,
            traceId: '',
            stopReason: 'timeout',
          };
          return json(res, 504, { error: `请求超时（${c.timeoutMs}ms）`, code: 'run.timeout' });
        }
        c.stats.last = {
          at: new Date().toISOString(),
          ok: out.ok,
          durationMs: out.durationMs,
          traceId: out.trace.traceId,
          stopReason: out.stopReason,
        };
        return json(res, 200, {
          text: out.text,
          ok: out.ok,
          stopReason: out.stopReason,
          tokens: out.tokens,
          // 与 CLI 同一个口径：没有读数时是 null（「不知道」不是「免费」）
          costUsd: out.costUsd ?? null,
          durationMs: out.durationMs,
          skills: out.skills,
          subagents: out.subagents,
          traceId: out.trace.traceId,
        });
      }
    }
    return json(res, 404, { error: `没有这个端点: ${req.method} ${url}` });
  } catch (e) {
    const status = statusOf(e);
    const known = e instanceof HarnessError;
    // 未分类异常不回显 message：它可能带绝对路径、上游响应片段甚至凭据片段，
    // 而「内部为什么坏」应该进服务端日志，不是进调用方的 JSON。已知错误码的
    // 文案是**为调用方写的**，照旧透出。
    if (!known) logInternal(url, req.method ?? '?', e);
    return json(res, status, {
      error: known ? e.message : 'internal error（详细原因见服务端日志）',
      ...(known ? { code: e.code } : {}),
    });
  }
}

/**
 * 只读面要的运行时视图（`web.ts` 的入参）。装配只在这一处，免得两处口径漂移
 * ——「在跑吗」与「上一次结果」必须来自同一个 `stats` 对象才自洽。
 */
function readRuntime(c: HandlerCtx): ReadRuntime {
  return {
    config: c.config,
    assets: c.state.assets,
    store: c.store,
    startedAt: c.startedAt,
    authEnabled: c.auth.enabled,
    authorize: (req) => c.auth.identify(req) !== null,
    maxQueue: c.maxQueue,
    queued: () => c.queued(),
    running: () => c.stats.running > 0,
    lastRun: () => c.stats.last,
  };
}

function controlRuntime(c: HandlerCtx): ControlRuntime {
  return {
    config: c.config,
    store: c.store,
    auth: c.auth,
    jobs: c.jobs,
    loop: c.loop,
    ...(c.client !== undefined ? { client: c.client } : {}),
    maxBody: c.maxBody,
    refreshAssets: () => c.refreshAssets(),
  };
}
