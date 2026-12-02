import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AssetSet } from '../assets/types.js';
import type { HarnessConfig } from '../config/index.js';
import { buildOverview, type ReadStore } from '../store/index.js';
import { isSafeReportName } from '../store/read/reports.js';
import { workspaceOverview } from '../store/read/workspace.js';
import { serveEcharts } from './asset-echarts.js';
import { authorized } from './http.js';
import { BOARD_HTML } from './page/shell.js';
import { type MatchResult, matchPath, matchRoute, openApiDocument, ROUTES } from './routes.js';

/**
 * 只读面的**分发**：路由表里 `owner: 'read'` 的条目全部在这里落地。
 *
 * 五条硬规矩：
 *
 * 1. **写方法一律 405，且带 `allow` 头**。判据 15 要求 `POST /evals` 之类拿 404/405；
 *    选 405 是为了让「接口存在，但不许写」和「没有这个接口」可区分 —— 前者是设计，
 *    后者是敲错了地址，运维排查时需要的处置完全不同。
 * 2. **先判鉴权再碰数据**。报告与账本里有失败用例原文、提案正文、绝对路径；读它们
 *    和 `/v1/run` 一样要凭据。反过来，看板 HTML 与 openapi 是纯静态壳（不含任何
 *    工作区数据），它们不鉴权 —— 浏览器没有方便的带 header 方式，而静态壳公开换来
 *    的是「打开就知道该敲哪条命令」。
 * 3. **只读**。整条链上没有写操作（判据 15 用目录 mtime 验这件事）。
 * 4. **后端无关**。所有数据经 `ReadStore`（文件或 Postgres），这里不出现
 *    `readFileSync` —— 换后端不该改路由层。
 * 5. **形状只增不改**。老字段（`reports` / `cycles` / `raw`）保持不变，新东西用新
 *    字段挂上去。看板与 curl 是同一个契约的两端，改形状会连带把别人脚本里的用法改掉。
 */
export interface LastRun {
  readonly at: string;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly traceId: string;
  readonly stopReason?: string;
}

export interface ReadRuntime {
  readonly config: HarnessConfig;
  /** 进程启动时的资产快照（和 `/health` 报的是同一份） */
  readonly assets: AssetSet;
  readonly startedAt: number;
  /** 已解析的 key；缺席 = 只服务回环 */
  readonly apiKey: string | undefined;
  readonly maxQueue: number;
  /** 读数层。文件或 Postgres，由启动时决定 */
  readonly store: ReadStore;
  queued(): number;
  running(): boolean;
  lastRun(): LastRun | null;
}

/**
 * 处理一条只读请求。
 *
 * 返回 `false` = 这条路径不归它管（调用方继续走自己的 404）。返回 `true` = 响应
 * 已经写完了 —— 此时调用方**不许**再写任何东西（双写是 `ERR_HTTP_HEADERS_SENT`）。
 */
export async function handleReadRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: string,
  rt: ReadRuntime,
): Promise<boolean> {
  const parsed = new URL(url, 'http://127.0.0.1');
  // **不先整体解码**：`%2F` 解码后会变成路径分隔符，于是 `/api/reports/..%2Fsecret.json`
  // 会被切成 5 段、匹配不上路由，最后报 404（「没这个接口」）—— 而真因是这个名字
  // 非法。先按段匹配、再解码参数，才能给出 400 这个准确的理由。
  const pathname = parsed.pathname;
  const method = req.method ?? 'GET';
  const head = method === 'HEAD';

  // 只处理**只读那张表**里的路径。`/v1/run` 这类 owner='core' 的必须放行给 serve.ts，
  // 否则 POST /v1/run 会被这里的 405 挡掉 —— 一个只读面把写入口掐死，是这类改造里
  // 最容易犯且最难在测试里发现的错误（因为「405」看着像正常工作）。
  if (method !== 'GET' && !head) {
    const allowed = readMethodsAt(pathname);
    if (allowed.length === 0) return false;
    res.setHeader('allow', allowed.join(', '));
    send(
      res,
      405,
      { error: `${pathname} 只读：允许 ${allowed.join(' / ')}`, code: 'web.read_only' },
      false,
    );
    return true;
  }

  const hit = matchRoute('GET', pathname);
  if (hit === null || hit.route.owner !== 'read') return false;

  if (hit.route.needsAuth && !authorized(req, rt.apiKey)) {
    res.setHeader('www-authenticate', 'Bearer');
    send(
      res,
      401,
      {
        error:
          rt.apiKey === undefined
            ? '只接受回环地址的请求：对外监听请配 server.apiKeyEnv 并带 Bearer key'
            : '需要 authorization: Bearer <key>',
        code: 'web.unauthorized',
      },
      head,
    );
    return true;
  }

  // 静态资源自己写响应（带 ETag / gzip / 304），不进下面的 Reply 通道：
  // 那两个通道只认 JSON 与 HTML，硬塞一个 JS 会逼着它们长出第三种分支。
  if (serveEcharts(req, res, pathname)) return true;

  const body = await handlerFor({ route: hit.route, params: decodeParams(hit.params) }, parsed, rt);
  if (body.html !== undefined) {
    sendHtml(res, body.status, body.html, head);
    return true;
  }
  send(res, body.status, body.json, head);
  return true;
}

interface Reply {
  readonly status: number;
  readonly json?: unknown;
  readonly html?: string;
}

/** 这个路径上**只读面**允许的方法（405 的 `allow` 头）。排除 owner='core' 的路径 */
function readMethodsAt(pathname: string): string[] {
  return ROUTES.filter((r) => r.owner === 'read' && matchPath(r.path, pathname) !== null).map(
    (r) => r.method,
  );
}

async function handlerFor(hit: MatchResult, url: URL, rt: ReadRuntime): Promise<Reply> {
  const { route, params } = hit;
  const q = url.searchParams;
  switch (route.path) {
    case '/':
      return { status: 200, html: BOARD_HTML };
    case '/openapi.json':
      return { status: 200, json: openApiDocument() };
    case '/api/overview': {
      const overview = await overviewOf(rt);
      return { status: 200, json: { ...overview, queue: queueState(rt) } };
    }
    case '/api/trend': {
      const points = await rt.store.trend(numberParam(q, 'limit') ?? 30);
      return { status: 200, json: { points } };
    }
    case '/api/compare':
      return compareReply(rt, q);
    case '/api/workspace': {
      // 老接口：形状**逐字保持不变**（有人拿它做监控，改字段就是改别人的脚本）。
      // 数据仍从同一个 store 取，所以它和 `/api/overview` 不会给出两个口径。
      const o = (await overviewOf(rt)) as {
        assets: { running: string; onDisk: string | null; drift: boolean | null };
        counts: Record<string, number>;
        worker: unknown;
      };
      const fileView = workspaceOverview(rt.config, rt.assets);
      return {
        status: 200,
        json: {
          ...fileView,
          assets: o.assets.running,
          assetsOnDisk: o.assets.onDisk,
          assetDrift: o.assets.drift,
          counts: {
            evals: o.counts.evals,
            reports: o.counts.reports,
            cycles: o.counts.cycles,
            journalEntries: o.counts.journalEntries,
          },
        },
      };
    }
    case '/api/reports': {
      const limit = numberParam(q, 'limit');
      const offset = numberParam(q, 'offset');
      const text = q.get('q');
      const since = q.get('since');
      // `RunQuery` 的字段都是 `?: T | undefined`，直接传：URL 参数缺席就是
      // `undefined`，而「缺席」与「展开成空对象」在这一层是同一件事
      const page = await rt.store.runs({
        q: text ?? undefined,
        onlyFailed: q.get('onlyFailed') === '1' || q.get('onlyFailed') === 'true',
        since: since ?? undefined,
        limit,
        offset,
      });
      return {
        status: 200,
        json: { total: page.total, reports: page.items, invalid: page.invalid },
      };
    }
    case '/api/reports/:name':
      return reportReply(rt, params.name ?? '');
    case '/api/rsi/cycles': {
      const cycles = await rt.store.cycles(numberParam(q, 'limit') ?? 50);
      return { status: 200, json: { cycles } };
    }
    case '/api/rsi/cycles/:id': {
      const one = await rt.store.cycle(params.id ?? '');
      return one === null
        ? { status: 404, json: { error: `没有这一轮：${params.id ?? ''}` } }
        : { status: 200, json: { cycle: one } };
    }
    case '/api/rsi/journal': {
      const text = q.get('q');
      const kind = q.get('kind');
      const status = q.get('status');
      const limit = numberParam(q, 'limit');
      const offset = numberParam(q, 'offset');
      const page = await rt.store.journal({
        q: text ?? undefined,
        // 白名单之外的取值一律当「不筛」：数据库后端会拿它拼 where，多一个未知值
        // 会让整个查询返回空 —— 而页面上看起来像「没有记录」
        kind: kind === 'asset' || kind === 'code' ? kind : undefined,
        status: status === 'accepted' || status === 'rejected' ? status : undefined,
        limit,
        offset,
      });
      return { status: 200, json: page };
    }
    case '/api/rsi/worker':
      // worker 的锁是**进程级**的（文件锁、单机语义），库里没有它。所以这一块
      // 始终读盘 —— 与读数后端无关，也不受"库连上了"影响。
      return { status: 200, json: workspaceOverview(rt.config, rt.assets).worker };
    case '/api/progress':
      return { status: 200, json: queueState(rt) };
    default:
      // 路由表与 handler 不同步时走到这里 —— 宁可 501 也不要静默 200 空对象
      return { status: 501, json: { error: `路由 ${route.path} 还没有处理器` } };
  }
}

async function overviewOf(rt: ReadRuntime): Promise<Record<string, unknown>> {
  let onDisk: string | null = null;
  try {
    onDisk = workspaceOverview(rt.config, rt.assets).assetsOnDisk;
  } catch {
    onDisk = null;
  }
  return buildOverview(rt.store, rt.config, {
    running: rt.assets.fingerprint,
    onDisk,
    drift: onDisk === null ? null : onDisk !== rt.assets.fingerprint,
  });
}

function queueState(rt: ReadRuntime): Record<string, unknown> {
  return {
    running: rt.running(),
    queued: rt.queued(),
    maxQueue: rt.maxQueue,
    uptimeMs: Date.now() - rt.startedAt,
    lastRun: rt.lastRun(),
    at: new Date().toISOString(),
  };
}

async function reportReply(rt: ReadRuntime, name: string): Promise<Reply> {
  // 名字白名单在**碰存储之前**：`..%2Fsecret.json` 这类请求是调用方写错了，
  // 它该拿 400（「你的请求不合法」），而不是 404（「这里没有这份报告」）——
  // 后者会让人以为"名字对了但报告被删了"
  if (!isSafeReportName(name)) {
    return { status: 400, json: { error: '报告名只能是 .json 文件名（不接受路径分隔符）' } };
  }
  const detail = await rt.store.run(name);
  if (detail === null) {
    return { status: 404, json: { error: `没有这份报告：${name}`, code: 'report.not_found' } };
  }
  return {
    status: 200,
    json: {
      name: detail.name,
      raw: detail.raw,
      run: detail,
      // 原件不在了（只留摘要）时，页面要说"原件已不在"而不是渲染空页 —— 这个布尔
      // 就是给那句话用的，别让前端去猜 `raw === null` 是什么意思
      rawAvailable: detail.raw !== null,
    },
  };
}

/**
 * 两份报告逐用例对比。
 *
 * 缺省取最近两份：**没有任何参数也返回 200**。这不是宽容 —— 最常见的用法就是
 * "打开对比页看看最近两次有什么变化"，要求调用方先查列表再传两个名字，等于把一步
 * 操作拆成三步。
 */
async function compareReply(rt: ReadRuntime, q: URLSearchParams): Promise<Reply> {
  let a = q.get('a') ?? undefined;
  let b = q.get('b') ?? undefined;
  if (a === undefined || b === undefined) {
    // 缺省语义：**A 是时间上更早的那份（基准），B 是更新的那份（候选）**。
    // `runs()` 按时间倒序，所以以前直接取 items[0]/items[1] 会把"新 vs 旧"当成
    // "基准 vs 候选" —— 看板上于是常常显示"退步了"，而事实是对比方向反了。
    const recent = await rt.store.runs({ limit: 5 });
    const names = recent.items.map((r) => r.name);
    if (a === undefined && b === undefined) {
      b = names[0];
      a = names[1];
    } else if (a === undefined) {
      a = names.find((n) => n !== b);
    } else {
      b = names.find((n) => n !== a) ?? names[0];
    }
  }
  if (a === undefined || b === undefined) {
    return { status: 200, json: { a: null, b: null, cases: [], changed: 0 } };
  }
  const [left, right] = await Promise.all([rt.store.run(a), rt.store.run(b)]);
  if (left === null || right === null) {
    return { status: 404, json: { error: `找不到要对比的报告：${a} / ${b}` } };
  }
  const map = new Map<string, { name: string; a: boolean | null; b: boolean | null }>();
  for (const c of left.cases) map.set(c.name, { name: c.name, a: c.passed, b: null });
  for (const c of right.cases) {
    const hit = map.get(c.name);
    if (hit === undefined) map.set(c.name, { name: c.name, a: null, b: c.passed });
    else hit.b = c.passed;
  }
  const cases = [...map.values()].sort((x, y) => x.name.localeCompare(y.name));
  return {
    status: 200,
    json: {
      a: brief(left),
      b: brief(right),
      cases,
      changed: cases.filter((c) => c.a !== c.b).length,
    },
  };
}

function brief(run: NonNullable<Awaited<ReturnType<ReadStore['run']>>>): Record<string, unknown> {
  return {
    name: run.name,
    finishedAt: run.finishedAt,
    total: run.total,
    passed: run.passed,
    passRate: run.passRate,
    tokens: run.tokens,
    costUsd: run.costUsd,
  };
}

/** 数值查询参数：非数字当作没传（而不是 NaN 进 SQL） */
function numberParam(q: URLSearchParams, key: string): number | undefined {
  const raw = q.get(key);
  if (raw === null) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/** 路径参数逐个解码；解不开就按原样（随后会被各自的白名单挡掉） */
function decodeParams(params: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function send(res: ServerResponse, status: number, body: unknown, head: boolean): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    // 只读数据一律不缓存：看板的价值在于「现在是什么样」
    'cache-control': 'no-store',
  });
  if (head) res.end();
  else res.end(text);
}

function sendHtml(res: ServerResponse, status: number, html: string, head: boolean): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(html),
    /* 整页 CSS/JS 都内联在这个响应里，缓存住就等于把界面钉死在旧版本上。
       没有 ETag / Last-Modified 时浏览器会自己决定要不要复用，实测重部署后
       仍有人看到上一版界面 —— 直接禁掉，让每次刷新都取当前进程的页面。 */
    'cache-control': 'no-store',
  });
  if (head) res.end();
  else res.end(html);
}
