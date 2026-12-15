#!/usr/bin/env node
/**
 * 把 `src/server/page/client/main.ts`（Preact + htm 客户端）打成一个自托管脚本
 * `src/server/assets/app.min.js`。
 *
 * 与 `build-echarts.mjs` 同样的发布纪律：产物**入库**，因为部署侧是
 * `npm ci --omit=dev` 后直接跑 `dist`，机器上没有 esbuild；`npm run build` 只做
 * `copy-assets` 拷贝。改了客户端源码后跑 `npm run assets` 重新生成。
 *
 * 零外链：preact 与 htm 都被打进这一个文件，运行时不访问任何 CDN。
 */
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'src/server/assets/app.min.js');

mkdirSync(dirname(out), { recursive: true });

await build({
  entryPoints: [join(root, 'src/server/page/client/main.ts')],
  outfile: out,
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2019'],
  legalComments: 'none',
  logLevel: 'warning',
});

const bytes = statSync(out).size;
const gz = gzipSync(readFileSync(out), { level: 9 }).length;
const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
console.log(`app.min.js → ${kb(bytes)}（gzip ${kb(gz)}）`);
