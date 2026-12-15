import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  allowedMethods,
  knownPath,
  matchPath,
  matchRoute,
  openApiDocument,
  ROUTES,
  routeKey,
} from '../../src/server/routes.ts';

/**
 * 路由表（`routes.ts` 是**唯一**来源：分发、405、openapi 都从它派生）。
 *
 * 这几条断言的价值不在"函数能跑"，而在几条结构不变量：
 * - 同一 `method + path` 不许出现两次（重复定义时先命中的那条赢，另一条永远死掉，
 *   而且从代码上看不出来）；
 * - 每个 `/api/*` 都必须要凭据（漏一个 `needsAuth` 就等于开了一个匿名读口）；
 * - `openapi` 与路由表是**同一份数据**的两种展示，不可能互相漂移。
 */

describe('路由表', () => {
  it('没有重复的 method + path', () => {
    const seen = new Set<string>();
    for (const r of ROUTES) {
      const k = routeKey(r);
      assert.equal(seen.has(k), false, `路由重复：${k}`);
      seen.add(k);
    }
  });

  it('除静态壳、健康检查与文档外，一律要凭据', () => {
    // 公开面 = 不含任何工作区数据的字节：看板壳、它的图表库、健康检查、openapi。
    // `/assets/*` 必须公开，因为浏览器用 `<script src>` 取它时**没法**带 header ——
    // 要凭据就等于看板永远画不出图。它和 `/` 是同一类东西（纯静态），
    // 所以这里放行的是"静态"这条性质，不是"图方便"。
    const publicPaths = new Set([
      '/',
      '/assets/echarts.js',
      '/assets/app.js',
      '/health',
      '/v1/health',
      '/openapi.json',
      // 操作面的入口两条：登录必须能在未登录时调到（否则拿不到会话）；
      // session 是状态探针，未登录也回 200 + authenticated:false（不含工作区数据）。
      '/api/auth/login',
      '/api/auth/session',
    ]);
    for (const r of ROUTES) {
      if (publicPaths.has(r.path)) {
        assert.equal(r.needsAuth, false, `${r.path} 是公开的，不该要凭据`);
        continue;
      }
      assert.equal(r.needsAuth, true, `${r.method} ${r.path} 忘了 needsAuth —— 这会是匿名读口`);
    }
  });

  it('每条路由都有摘要与分组（否则 openapi 里是一片空白）', () => {
    for (const r of ROUTES) {
      assert.ok(r.summary.length > 4, `${r.path} 缺 summary`);
      assert.ok(r.group.length > 0, `${r.path} 缺 group`);
    }
  });

  it('matchPath：冒号段捕获、尾斜杠容错、不跨层级', () => {
    assert.deepEqual(matchPath('/api/reports/:name', '/api/reports/a.json'), { name: 'a.json' });
    assert.deepEqual(matchPath('/api/reports/:name', '/api/reports/a/b.json'), null);
    // 尾斜杠**不**做容错：`/api/x/` 是另一条路径，该 404 就 404，
    // 比"悄悄接受但行为不同"好排查
    assert.equal(matchPath('/api/rsi/cycles', '/api/rsi/cycles/'), null);
    assert.deepEqual(matchPath('/api', '/api/x'), null);
    assert.deepEqual(matchPath('/health', '/health'), {});
  });

  it('matchRoute：方法不进路径，未知方法给 null 但路径仍然 known', () => {
    const hit = matchRoute('GET', '/api/reports/a.json');
    assert.ok(hit);
    assert.deepEqual(hit.params, { name: 'a.json' });
    assert.equal(matchRoute('DELETE', '/api/reports/a.json'), null);
    // 405 的前提：路径存在、方法不对。这两件事必须分得开，否则 DELETE 会拿到 404
    assert.equal(knownPath('/api/reports/a.json'), true);
    assert.equal(knownPath('/api/nope'), false);
    assert.deepEqual(allowedMethods('/api/reports/a.json'), ['GET']);
  });

  it('openapi 由路由表派生：路径、方法、凭据一一对应', () => {
    const doc = openApiDocument() as {
      openapi: string;
      paths: Record<string, Record<string, { security: unknown[]; tags: string[] }>>;
    };
    assert.equal(doc.openapi, '3.1.0');
    assert.deepEqual(Object.keys(doc.paths).sort(), [...new Set(ROUTES.map((r) => r.path))].sort());
    for (const r of ROUTES) {
      const op = doc.paths[r.path]?.[r.method.toLowerCase()];
      assert.ok(op, `openapi 里缺 ${r.method} ${r.path}`);
      assert.deepEqual(op.tags, [r.group]);
      assert.equal(
        op.security.length > 0,
        r.needsAuth,
        `${r.path} 的 security 与 needsAuth 不一致`,
      );
    }
  });
});
