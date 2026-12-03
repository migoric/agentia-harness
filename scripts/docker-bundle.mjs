#!/usr/bin/env node
/**
 * 打一个「上岛包」：Dockerfile + app.tar.gz + docker-compose.yaml + .env 示例。
 *
 * 为什么需要这个脚本：目标构建机上只有 `unc file upload`（单文件），没有解压命令。
 * 于是源码必须以**一个**压缩包进去，由 Dockerfile 里的 `ADD` 解压。手搓那个 tar 容易
 * 漏文件（漏了 `tsconfig.build.json` 也能过 `npm ci`，构建到一半才炸），所以固定下来。
 *
 * ⚠️ 这套要求目标机**会 `docker build`**。绿联 NAS 不会（`compose up` 没有 `--build`，
 * 也没有 `docker load`），在那上面这份包会静默失败：项目建出来、容器数 0、日志空。
 * NAS 走 `deploy/nas/docker-compose.yaml` 那套「运行时解包」，步骤见 docs/deploy.md 第七节。
 *
 * 用法：
 *   node scripts/docker-bundle.mjs [--out dist-docker]
 *
 * 产物：
 *   dist-docker/Dockerfile             ← docker/Dockerfile.bundle
 *   dist-docker/app.tar.gz             ← 构建所需的源码子集（不含 node_modules/dist/tests）
 *   dist-docker/docker-compose.yaml    ← 根 compose 的副本
 *   dist-docker/.env.example           ← 口令模板
 *
 * `workspace/` 不在这里打：它是**运营者的数据**，不是镜像内容，单独上传。
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outArg = process.argv.indexOf('--out');
const out = resolve(repo, outArg > -1 ? process.argv[outArg + 1] : 'dist-docker');

// 进 tar 的路径是**白名单**：多一个 `tests/` 只会让镜像构建变慢，少一个
// `tsconfig.build.json` 会让 `npm run build` 直接失败，所以两条都写死在这里。
//
// `scripts/` 下只取 `npm run build` 真正调用的两个：漏了它们，构建停在
// `Cannot find module '/app/scripts/copy-assets.mjs'`（2026-12-03 实测）。
const INCLUDE = [
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'tsconfig.build.json',
  'src',
  'scripts/copy-assets.mjs',
  'scripts/build-stamp.mjs',
  'docker/entrypoint.sh',
];

for (const p of INCLUDE) {
  if (!existsSync(resolve(repo, p))) {
    console.error(`缺少必需路径：${p}`);
    process.exit(1);
  }
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// `--no-xdev` 不必：白名单里没有符号链接指向卷外。`-z` 是为了上传快一点。
// `--exclude` 两条是必须的：macOS 的 AppleDouble `._x.json` 是二进制元数据却带 `.json`
// 后缀，打进包会让「坏记录拒绝跳过」的读取策略整体失败（容器部署时表现为无限重启）。
execFileSync(
  'tar',
  [
    '-czf',
    resolve(out, 'app.tar.gz'),
    '--exclude=._*',
    '--exclude=.DS_Store',
    '-C',
    repo,
    ...INCLUDE,
  ],
  { stdio: 'inherit' },
);

copyFileSync(resolve(repo, 'docker/Dockerfile.bundle'), resolve(out, 'Dockerfile'));
copyFileSync(resolve(repo, 'docker-compose.yml'), resolve(out, 'docker-compose.yaml'));
copyFileSync(resolve(repo, '.env.example'), resolve(out, '.env.example'));

const size = execFileSync('du', ['-h', resolve(out, 'app.tar.gz')], { encoding: 'utf8' }).split(
  '\t',
)[0];
console.log(`上岛包就绪：${out}`);
console.log(`  app.tar.gz ${size}`);
console.log(
  '  下一步：把 Dockerfile / app.tar.gz / docker-compose.yaml / .env 传上去，再 unc docker compose up',
);
