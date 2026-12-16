/**
 * 控制台的单页 HTML 外壳。
 *
 * 壳里只有样式、首屏静态骨架与两个同源脚本引用：
 * - `/assets/echarts.js` —— 自托管的图表子集（见 `src/server/asset-files.ts` 的说明）
 * - `/assets/app.js` —— Preact + htm 客户端包（源码在 `page/client/`，由
 *   `scripts/build-app.mjs` 打包并入库，`copy-assets` 拷进 dist）
 *
 * 壳自身仍然：**零外链**、**纯读**、**数据只走 Preact 文本节点**（不再拼接 HTML 字符串）。
 * 脚本带 ETag + must-revalidate：发布后刷新即拿到新版本，不需要清缓存。
 */

import { APP_PATH, ECHARTS_PATH } from '../asset-files.js';
import { BOARD_STYLE } from './style.js';

/**
 * 本进程的启动时刻（UTC），写进侧栏当**新代码标记**。
 *
 * 取的是模块求值时间，即 `serve` 起来的时刻 —— 重部署后容器重启，这个值必然变。
 * 现场反馈「部署完刷新还是老界面」时，先看这枚标记在不在。
 */
const BOOT_AT = `${new Date().toISOString().slice(11, 16)}Z`;

export const BOARD_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<meta name="harness-boot" content="${BOOT_AT}">
<link rel="icon" href="data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 32 32%22><rect width=%2232%22 height=%2232%22 rx=%224%22 fill=%22%23161715%22/><rect x=%226.5%22 y=%226.5%22 width=%2219%22 height=%2219%22 fill=%22none%22 stroke=%22%23efede6%22 stroke-width=%221.6%22/><path d=%22M10 12.5h12M10 16h9M10 19.5h6%22 stroke=%22%23e28a5f%22 stroke-width=%221.6%22 stroke-linecap=%22round%22/></svg>">
<title>harness · 控制台</title>
<style>
${BOARD_STYLE}
</style>
</head>
<body>
<div id="app">
  <div class="boot">
    <div class="boot-brand"><b>harness</b><span>console</span></div>
    <div>正在载入看板…</div>
    <div class="boot-foot">
      <span class="badge">只读看板</span>
      <span class="badge" id="boot" title="服务进程启动时刻（UTC）。看不到这一枚 = 你拿到的是旧页面">启动 ${BOOT_AT}</span>
    </div>
  </div>
</div>
<noscript>看板需要启用 JavaScript。</noscript>
<script src="${ECHARTS_PATH}"></script>
<script src="${APP_PATH}"></script>
</body>
</html>
`;
