/**
 * 控制台的单页 HTML（壳 + 客户端内核）。
 *
 * 为什么内联成 TS 字符串而不是 `assets/` 里的 .html：
 *
 * 1. **一个响应就是整页**。壳、样式、客户端逻辑一次取回，没有「HTML 到了、样式还没到」
 *    的中间态。`src/server/assets/` 里只有一个第三方文件（ECharts），它走独立请求 +
 *    ETag —— 那是例外不是惯例：近 500 KB 的东西塞进每次刷新的小壳里不合适，
 *    而且它内部的字符会截断这个模板字面量（见下面第三条）。
 * 2. **它没有独立演化的需求**。看板与 `/api/*` 是同一份契约的两端，同步改动本来就是
 *    常态；拆成两个文件只会让「改了 API 忘了改页面」变成更可能的事。
 *
 * 三条约束写在代码里（也是评审时的硬要求）：
 *
 * - **零外链**。没有 CDN、没有字体、没有图标库 —— 内网部署时外链要么拖慢首屏，
 *   要么在断网时让整页空白。图表库也照这条办：`/assets/echarts.js` 是同源自托管
 *   （`asset-echarts.ts`），不是 CDN。
 * - **纯读**。页面只发 GET，唯一的写操作是把 key 放进 `sessionStorage`。
 * - **数据一律走 `textContent`**。报告名、失败用例原文、账本正文都来自工作区，
 *   用 `innerHTML` 拼接等于把「谁能在 evals/ 里写文件」变成「谁能在这个域里执行脚本」。
 *
 * 客户端代码刻意**不用模板字符串**：它整体活在一个模板字符串里，反引号会当场
 * 截断它，而 TS 报的是一串看不懂的「Module declaration names may only use quoted
 * strings」（`docs/` 里记过这条坑）。所以全部用 `'` + 拼接。
 */

import { BOARD_CHART } from './page-chart.js';
import { BOARD_CORE } from './page-core.js';
import { BOARD_STYLE } from './page-style.js';
import { BOARD_VIEWS } from './page-views.js';
import { BOARD_VIEWS_CASES } from './page-views-cases.js';
import { BOARD_VIEWS_EXTRA } from './page-views2.js';
import { BOARD_VIEWS_COMPARE } from './page-views3.js';

/**
 * 本进程的启动时刻（UTC），写进侧栏当**新代码标记**。
 *
 * 取的是模块求值时间，即 `serve` 起来的时刻 —— 重部署后容器重启，这个值必然变。
 * 现场反馈「部署完刷新还是老界面」时，先看这枚标记在不在：不在 = 拿到的还是旧
 * 页面（缓存或连错了实例），在 = 页面已经是这一版的代码。靠肉眼比对版式判断
 * 「是不是新的」太不可靠，一次改版改的就是版式本身。
 */
const BOOT_AT = new Date().toISOString().slice(11, 16) + 'Z';

export const BOARD_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<link rel="icon" href="data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 32 32%22><rect width=%2232%22 height=%2232%22 rx=%224%22 fill=%22%2315161a%22/><path d=%22M7 11h18M7 16h18M7 21h11%22 stroke=%22%23e6e7ea%22 stroke-width=%222%22/></svg>">
<title>harness · 控制台</title>
<style>
${BOARD_STYLE}
</style>
</head>
<body>
<div class="app">
  <aside class="side">
    <div class="brand"><b>harness</b><span>console</span></div>
    <div class="ws"><div class="k">工作区</div><div class="v" id="wsname">…</div></div>
    <nav class="nav" id="nav">
      <a href="#/overview" data-route="overview">总览</a>
      <a href="#/runs" data-route="runs">评测报告</a>
      <a href="#/compare" data-route="compare">两份对比</a>
      <a href="#/cycles" data-route="cycles">RSI 轮次</a>
      <a href="#/ledger" data-route="ledger">决策账本</a>
      <a href="#/system" data-route="system">系统信息</a>
    </nav>
    <div class="spacer"></div>
    <div class="foot">
      <div class="badge"><span class="dot" id="livedot"></span><span id="livetext">正在载入…</span></div>
      <div class="badge"><span id="backend">backend …</span></div>
      <div class="badge" title="写工作区（evals / assets / journal）只在 CLI 与 rsi --watch 里">只读看板</div>
      <div class="badge" id="boot" title="服务进程启动时刻（UTC）。看不到这一枚 = 你拿到的是旧页面">启动 ${BOOT_AT}</div>
      <button class="ghost" id="theme">切换亮/暗</button>
    </div>
  </aside>
  <div class="main">
    <header class="top">
      <div>
        <h1 id="ttl">总览</h1>
        <div class="sub" id="sub">这一版资产跑得怎么样</div>
      </div>
      <div class="grow"></div>
      <label class="search"><input id="q" type="search" placeholder="搜索报告 / 用例 / 提案" aria-label="搜索"><kbd>⌘K</kbd></label>
      <button class="ghost" id="refresh" title="重新取数">刷新</button>
    </header>
    <div class="wrap" id="view"></div>
  </div>
</div>
<div class="palette" id="palette" role="dialog" aria-label="跳转">
  <div class="box">
    <input id="pinput" type="text" placeholder="跳到…（页面、报告、轮次）" aria-label="跳转">
    <ul id="plist" role="listbox"></ul>
  </div>
</div>
<div class="toast" id="toast" role="status"></div>
<!-- 自托管的 ECharts 子集（不是 CDN，也不是内联：内联会被反引号截断，且每次刷新重传 500 KB） -->
<script src="/assets/echarts.js"></script>
<script>
(function () {
  'use strict';
  var view = document.getElementById('view');
  var ttl = document.getElementById('ttl');
  var sub = document.getElementById('sub');
  var nav = document.getElementById('nav');
  var state = { route: '', parts: [], q: '', filter: '', live: true, at: 0, timer: 0, ticker: 0, cache: {}, keys: '' };

${BOARD_CHART}
${BOARD_VIEWS}
${BOARD_VIEWS_CASES}
${BOARD_VIEWS_EXTRA}
${BOARD_VIEWS_COMPARE}

${BOARD_CORE}
  route();
})();
</script>
</body>
</html>
`;
