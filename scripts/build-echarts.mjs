#!/usr/bin/env node
/**
 * 把 ECharts 按需打成**一个**可自托管的脚本，产物入库（`src/server/assets/echarts.min.js`）。
 *
 * 为什么不直接用 CDN 或 `echarts/dist/echarts.min.js`：
 *
 * - **CDN** 违反看板的「零外链」不变量（`tests/web.test.ts` 断言页面里没有 `src="https?:`），
 *   而且内网/断网时整块图变空白。
 * - **完整包** 1010 KB（min），按需版只要一小半 —— 页面本身才 80 KB，整包会让首页
 *   体积翻十倍，而这里只画一条折线。
 *
 * 为什么产物**入库**而不是构建时现打：harness 的部署是 `npm ci --omit=dev` + 跑 `dist`，
 * 机器上没有 esbuild 也不该有。所以这是一步**发布前**的生成动作：改了这里才需要重跑，
 * 平常 `npm run build` 只用 `tsc`（那一步会把这个文件拷进 `dist`）。
 *
 * 用法：`node scripts/build-echarts.mjs`（`npm run assets`）
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'src/server/assets/echarts.min.js');

// 只登记看板真用得上的部件。少一个会得到「画不出来」或「轴label 无效」，
// 多一个就是白传的字节 —— 这张清单和 page-chart.ts 里用到的 option 必须对得上。
// （末端数值走 line 的 endLabel，属 series 自带能力，不需要 MarkPointComponent；
//   也没有画 markLine 的地方，所以这两个组件都不登记。）
const entry = `
import * as echarts from 'echarts/core';
import { LineChart } from 'echarts/charts';
import { GridComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';

echarts.use([LineChart, GridComponent, TooltipComponent, CanvasRenderer]);

window.echarts = echarts;
`;

mkdirSync(dirname(out), { recursive: true });

const result = await build({
  stdin: {
    contents: entry,
    resolveDir: root,
    sourcefile: 'echarts-entry.ts',
    loader: 'ts',
  },
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2019'],
  legalComments: 'none',
  write: false,
  metafile: true,
});

const code = result.outputFiles[0].text;
// Apache-2.0 要求随分发保留许可与归属。压缩掉注释后仍要带这一行，
// 所以单独拼在文件头（`legalComments: 'none'` 是为了不让每条注释都留下）。
const banner = `/*! ECharts 5 (subset: line + tooltip + markLine) | Apache-2.0 | https://echarts.apache.org */\n`;
writeFileSync(out, banner + code);

const kb = (n) => (n / 1024).toFixed(1) + ' KB';
const gz = (await import('node:zlib')).gzipSync(readFileSync(out)).length;
console.log(`echarts 按需版 → ${out}`);
console.log(`  raw ${kb(statSync(out).size)} · gzip ${kb(gz)}`);
for (const [file, info] of Object.entries(result.metafile.outputs)) {
  if (info.entryPoint) console.log(`  entry ${file}`);
}
