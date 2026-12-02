/**
 * HTTP 写回与查询参数 —— 从 `web.ts` 搬出来（文件 394/400，只剩 6 行余量）。
 *
 * 搬的判据不是行数，是**职责**：`web.ts` 现在只剩「路由怎么判、数据从哪来」，
 * 而这里全部是「怎么把答复写出去」—— 两条链的失败模式完全不同（前者错在状态码与
 * 鉴权顺序，后者错在 header 与缓存）。混在一处时，读者为了看一个 `cache-control`
 * 要穿过两百行判定。
 *
 * 两个 `no-store` 都不是随手写的：只读面的价值在于「现在是什么样」，而整页 CSS/JS
 * 内联在响应里，缓存住就等于把界面钉死在旧版本上（重部署后仍有人看到上一版界面，
 * 实测过）。没有 ETag / Last-Modified 时浏览器会自己决定要不要复用。
 */

import type { ServerResponse } from 'node:http';
import type { ReadStore } from '../store/index.js';

export function brief(
  run: NonNullable<Awaited<ReturnType<ReadStore['run']>>>,
): Record<string, unknown> {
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
export function numberParam(q: URLSearchParams, key: string): number | undefined {
  const raw = q.get(key);
  if (raw === null) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/** 路径参数逐个解码；解不开就按原样（随后会被各自的白名单挡掉） */
export function decodeParams(params: Record<string, string>): Record<string, string> {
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

export function send(res: ServerResponse, status: number, body: unknown, head: boolean): void {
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

export function sendHtml(res: ServerResponse, status: number, html: string, head: boolean): void {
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
