/**
 * 看板同源静态资源：自托管的 ECharts 子集与 Preact+htm 客户端包。
 *
 * 为什么是独立静态文件而不是 CDN / 内联：
 * - **CDN 违反零外链**（内网/断网下要么拖慢首屏要么整块空白）。
 * - **内联进壳**：ECharts 近 500 KB，每次刷新重传；客户端包也走同一套
 *   ETag + gzip + 304，第二次起只回 304。
 *
 * 缓存策略 `max-age=0, must-revalidate`：内容摘要当 ETag，发布即生效，
 * 不存在「旧 app 配对 new API」的窗口。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { gzipSync } from 'node:zlib';

/** 看板里引用的固定路径。改这里必须同步改 `page/shell.ts` 的 `<script src>` */
export const ECHARTS_PATH = '/assets/echarts.js';
export const APP_PATH = '/assets/app.js';

interface Asset {
  readonly raw: Buffer;
  readonly gzip: Buffer;
  readonly etag: string;
}

const FILES: Readonly<Record<string, string>> = {
  [ECHARTS_PATH]: 'echarts.min.js',
  [APP_PATH]: 'app.min.js',
};

/** 懒加载：只有真的有人要这个文件才读盘 + 压缩 */
const caches = new Map<string, Asset>();

function load(pathname: string): Asset {
  const hit = caches.get(pathname);
  if (hit !== undefined) return hit;
  const file = FILES[pathname];
  if (file === undefined) throw new Error(`unknown asset ${pathname}`);
  const raw = readFileSync(new URL(`./assets/${file}`, import.meta.url));
  const asset: Asset = {
    raw,
    gzip: gzipSync(raw, { level: 9 }),
    etag: `"${createHash('sha256').update(raw).digest('base64url').slice(0, 20)}"`,
  };
  caches.set(pathname, asset);
  return asset;
}

/**
 * 这个路径归我管就写完响应并返回 `true`；否则返回 `false` 让调用方继续路由。
 * 只处理 GET/HEAD：其它方法交给上层按路由表回 405 + allow。
 */
export function serveAsset(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
  if (FILES[pathname] === undefined) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;

  const head = req.method === 'HEAD';
  const asset = load(pathname);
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
