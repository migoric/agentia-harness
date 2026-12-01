/**
 * 自托管的 ECharts 子集（`assets/echarts.min.js`，由 `scripts/build-echarts.mjs` 生成）。
 *
 * 为什么是「自托管的静态文件」而不是 CDN、也不是内联进页面：
 *
 * 1. **CDN 违反零外链**。看板的核心场景是内网/断网，CDN 要么拖慢首屏，要么让整块图
 *    变空白；`tests/web.test.ts` 也钉着「不许出现 src="https?:"」这条。
 * 2. **内联进页面则违反另一个不变量**：整页 HTML 活在一个模板字面量里，而 ECharts
 *    压完还有近 500 KB，里面的反引号会当场截断那个字符串（tsc 报的还是一句看不懂的
 *    「Module declaration names may only use quoted strings」）。而且每次刷新都要重传
 *    500 KB，页面本身才 80 KB。
 * 3. 走独立请求则两个问题都没有：页面仍是 no-store 的小壳，这个文件走 ETag + gzip，
 *    第二次起只回 304。
 *
 * 缓存策略取 `max-age=0, must-revalidate` 而不是长缓存 + 文件名带哈希：哈希方案要在
 * 模块求值时同步读文件算摘要才能拼进 HTML，一旦 dist 里少了这个文件就会连首页一起
 * 崩掉。内网 304 的成本近乎零，换来的是「发布即生效、不会有 60 秒的旧图表窗口」。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { gzipSync } from 'node:zlib';

/** 看板里引用的固定路径。改这里必须同步改 `page/shell.ts` 的 `<script src>` */
export const ECHARTS_PATH = '/assets/echarts.js';

interface Asset {
  readonly raw: Buffer;
  readonly gzip: Buffer;
  readonly etag: string;
}

/**
 * 懒加载：只有真的有人要这个文件才读盘 + 压缩。
 *
 * 启动时不做，是因为 `serve` 也跑在评测的临界路径上（`/v1/run`），而多数进程
 * 生命周期里没人打开看板 —— 不该为一个可能用不上的 500 KB 付 30 ms 启动时间。
 */
let cached: Asset | null = null;

function load(): Asset {
  if (cached !== null) return cached;
  const raw = readFileSync(new URL('./assets/echarts.min.js', import.meta.url));
  cached = {
    raw,
    gzip: gzipSync(raw, { level: 9 }),
    // 内容摘要当 ETag：文件没变就是同一条，变了立刻不同 —— 不需要维护版本号
    etag: `"${createHash('sha256').update(raw).digest('base64url').slice(0, 20)}"`,
  };
  return cached;
}

/**
 * 这个路径归我管就写完响应并返回 `true`；否则返回 `false` 让调用方继续路由。
 *
 * 只处理 GET/HEAD：其它方法返回 `false`，交给上层按路由表回 405 + `allow`——
 * 「资源在这儿，但不许这么动它」和「没有这个资源」是两种事。
 */
export function serveEcharts(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  if (pathname !== ECHARTS_PATH) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;

  const head = req.method === 'HEAD';
  const asset = load();
  const cacheControl = 'public, max-age=0, must-revalidate';

  if (req.headers['if-none-match'] === asset.etag) {
    res.writeHead(304, { etag: asset.etag, 'cache-control': cacheControl });
    res.end();
    return true;
  }

  const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');
  const body = gzip ? asset.gzip : asset.raw;
  res.writeHead(200, {
    'content-type': 'text/javascript; charset=utf-8',
    'content-length': body.length,
    etag: asset.etag,
    'cache-control': cacheControl,
    vary: 'accept-encoding',
    ...(gzip ? { 'content-encoding': 'gzip' } : {}),
  });
  if (head) res.end();
  else res.end(body);
  return true;
}
