#!/usr/bin/env node
/**
 * 把 `src/server/assets/` 的静态文件拷进 `dist/server/assets/`。
 *
 * `tsc` 只产 `.js` / `.d.ts`，不会带兄弟目录里的静态文件。漏这一步的表现是
 * 「开发环境好使、装出来的包上 `/assets/echarts.js` 404」—— 而 404 在页面上只是
 * 一块写着「图表库未加载」的空白，看不出根因。所以它是 `npm run build` 的一部分，
 * 不是发布前记得才做的手工动作。
 *
 * 为什么产物入库（而不是 build 时现打）：部署侧是 `npm ci --omit=dev` 后直接跑
 * `dist`，那里没有 esbuild 也不该有。要重新生成只在改了 `build-echarts.mjs` 时
 * （`npm run assets`），日常构建只做拷贝。
 */
import { cpSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const from = join(root, 'src/server/assets');
const to = join(root, 'dist/server/assets');

if (!existsSync(from)) {
  console.error('缺少 src/server/assets/ —— 先跑 npm run assets');
  process.exit(1);
}

cpSync(from, to, { recursive: true });
console.log(`assets → dist/server/assets（${readdirSync(to).join(', ')}）`);
