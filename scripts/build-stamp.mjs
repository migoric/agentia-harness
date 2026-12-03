#!/usr/bin/env node
/**
 * 构建戳 —— 回答「现在 NAS 上跑的是哪一份代码」，且**不占用版本号**。
 *
 * 起因是流程问题：以前要到 NAS 上验证一份改动，只能先 `bump` —— 因为 `run.sh` 打的
 * 「代码版本」来自 `package.json`，同版本重部署时两个不同的构建在读数里长得一模一样，
 * 只能靠「新功能有没有出现」反推（`docs/deploy.md` 记过这个坑）。于是验证这件事本身
 * 开始消耗版本号，而 npm 的版本号一旦发出去撤不回来。
 *
 * 版本号是**发布资产**：它对应 tag、GitHub Release、下游的依赖区间。构建标识是另一件事，
 * 它只该回答「这份二进制来自哪个提交、干净不干净、装的上游是哪一版」。两者混用的时候，
 * 验证代价被记在了发行历史上。
 *
 * 写进 `dist/BUILD` 而不是包根：`dist` 才是被部署的那一半（`app.tar.gz` 打的是
 * `dist node_modules package.json docker`），也不会跟着 `npm publish` 到包根目录去
 * 冒充一个「用户该看的东西」。
 *
 * 五段，都是「缺了就说不清」的那种：
 *
 * | 段 | 为什么 |
 * | --- | --- |
 * | 版本号 | 与 `package.json` 一致；发版前它就是**上一个**版本，这是正常的 |
 * | `git sha` | 同一版本的两个构建，唯一的硬区别 |
 * | `dirty` / `clean` | 从工作区直接打包时，NAS 上跑的代码可能**不对应任何提交** —— 必须看得出来 |
 * | `agentia@x.y.z` | 行为的一半来自上游；`package.json` 写的是区间，实装版本只有这里能读到 |
 * | 时刻 | 两次构建 sha 相同但时刻不同，说明有一次是重建（不是新提交） |
 *
 * 读不出来就写 `unknown` 而不是抛：发版包可能从没有 `.git` 的目录构建（source tarball、
 * 容器内构建），那时「说不清」是事实，让构建失败只会换一个更难查的症状。
 */
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function readVersion(rel) {
  try {
    const parsed = JSON.parse(readFileSync(join(root, rel), 'utf8'));
    return typeof parsed.version === 'string' ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

/** git 读不出来返回 undefined —— 「不知道」与「干净」不是一回事，别用空串糊过去 */
function git(args) {
  try {
    return execSync(`git ${args}`, {
      cwd: root,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }).trim();
  } catch {
    return undefined;
  }
}

const sha = git('rev-parse --short=7 HEAD');
const porcelain = git('status --porcelain');
const dirty = porcelain === undefined ? 'dirty=unknown' : porcelain === '' ? 'clean' : 'dirty';
const upstream = readVersion('node_modules/@migor/agentia/package.json');

const stamp = [
  readVersion('package.json') ?? 'version=unknown',
  sha ?? 'sha=unknown',
  dirty,
  upstream === undefined ? 'agentia=unknown' : `agentia@${upstream}`,
  new Date().toISOString(),
].join(' ');

const dist = join(root, 'dist');
if (!existsSync(dist)) mkdirSync(dist, { recursive: true });
writeFileSync(join(dist, 'BUILD'), `${stamp}\n`, 'utf8');
console.log(`BUILD → ${stamp}`);
