import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

/**
 * 容器化守卫 —— 用测试盯住「打包清单」这件事。
 *
 * 起因是一次真实的失败（2026-12-03）：`npm run build` 变成
 * `tsc && node scripts/copy-assets.mjs && node scripts/build-stamp.mjs`，而
 * `.dockerignore` 排着 `scripts`、`Dockerfile` 也没 COPY 它。表现是
 * `docker compose up --build` 在构建阶段报
 * `Cannot find module '/app/scripts/copy-assets.mjs'` —— 埋在 npm 输出里，看着像
 * 「镜像构建失败」，不像「漏了一个文件」。而本机没有 docker，这个错只会在别人的
 * 机器上出现。
 *
 * 所以把「build 脚本引用的东西必须在打包清单里」变成断言。三份清单各有各的漏法：
 *
 * 1. `Dockerfile`：上下文 COPY（本地 `docker compose build`）；
 * 2. `.dockerignore`：被 ignore 的路径**连 COPY 都拿不到**，是 1 的前提；
 * 3. `scripts/docker-bundle.mjs` 的白名单：`ADD app.tar.gz` 那条路（构建机在远端）。
 *
 * 只验「引用了什么」，不验构建是否真的能过 —— 后者需要 docker，CI 里没有。
 */

const ROOT = join(import.meta.dirname, '..', '..');

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8');
}

/** `npm run build` 里被 `node` 直接执行的脚本，如 `scripts/copy-assets.mjs`。 */
function scriptsInvokedByBuild(): string[] {
  const build = (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts
    .build;
  assert.ok(build !== undefined, 'package.json 里没有 build 脚本');
  const found = [...build.matchAll(/node\s+(scripts\/[\w.-]+\.mjs)/g)].map((m) => m[1] ?? '');
  assert.ok(found.length > 0, `build 脚本里没匹配到 scripts/*.mjs：${build}`);
  return found;
}

/** Dockerfile 里所有 COPY 的源路径（只看 build 阶段；`--from=` 的跳过）。 */
function copiedFromContext(dockerfile: string): string[] {
  const out: string[] = [];
  for (const line of dockerfile.split('\n')) {
    const m = /^COPY\s+(?!.*--from=)(.+)$/.exec(line.trim());
    if (m === null) continue;
    // 最后一段是目标路径，其余是源
    const parts = (m[1] ?? '').trim().split(/\s+/);
    out.push(...parts.slice(0, -1));
  }
  return out;
}

describe('容器化：build 需要的东西必须被打包进去', () => {
  it('Dockerfile 的 build 阶段 COPY 了 build 脚本依赖的每一个 scripts/*.mjs', () => {
    const copied = copiedFromContext(read('Dockerfile'));
    for (const script of scriptsInvokedByBuild()) {
      assert.ok(
        copied.includes(script),
        `Dockerfile 没有 COPY ${script} —— 构建会报 Cannot find module '/app/${script}'`,
      );
    }
  });

  it('.dockerignore 不让 scripts 被整体排除（被 ignore 的路径 COPY 不到）', () => {
    const ignored = read('.dockerignore')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('#'));
    assert.ok(
      !ignored.includes('scripts'),
      '.dockerignore 排除了 scripts —— Dockerfile 里的 COPY scripts/... 会静默失败',
    );
  });

  it('上岛包白名单（docker-bundle.mjs）覆盖同一组脚本', () => {
    const bundle = read('scripts/docker-bundle.mjs');
    for (const script of scriptsInvokedByBuild()) {
      assert.ok(
        bundle.includes(`'${script}'`),
        `docker-bundle.mjs 的 INCLUDE 缺 ${script} —— ADD app.tar.gz 那条路会构建失败`,
      );
    }
  });
});

describe('容器化：两个 Dockerfile 的运行时段不许分叉', () => {
  const root = read('Dockerfile');
  const bundle = read('docker/Dockerfile.bundle');

  it('都以非 root 运行', () => {
    for (const [name, text] of [
      ['Dockerfile', root],
      ['Dockerfile.bundle', bundle],
    ] as const) {
      assert.match(text, /^USER node$/m, `${name} 没有 USER node`);
    }
  });

  it('显式装同一个 pg 版本，且与 lock 一致', () => {
    const versions = new Set<string>();
    for (const text of [root, bundle]) {
      const m = /pg@(\d+\.\d+\.\d+)/.exec(text);
      assert.ok(m !== null, 'Dockerfile 里没找到 pg@x.y.z');
      versions.add(m[1] ?? '');
    }
    assert.equal(
      versions.size,
      1,
      `两个 Dockerfile 的 pg 版本不一致：${[...versions].join(' / ')}`,
    );

    const lock = JSON.parse(read('package-lock.json')) as {
      packages: Record<string, { version?: string }>;
    };
    const locked = lock.packages['node_modules/pg']?.version;
    assert.equal(
      [...versions][0],
      locked,
      `Dockerfile 的 pg@${[...versions][0]} 与 lock 的 ${locked} 不一致 —— 同一个镜像两次构建会拿到不同驱动`,
    );
  });

  it('健康检查指向 /health，且只问进程（不搭上库）', () => {
    for (const [name, text] of [
      ['Dockerfile', root],
      ['Dockerfile.bundle', bundle],
    ] as const) {
      assert.match(text, /HEALTHCHECK[\s\S]{0,400}\/health/, `${name} 的 HEALTHCHECK 没查 /health`);
      assert.doesNotMatch(
        text,
        /HEALTHCHECK[\s\S]{0,400}pg_isready/,
        `${name} 的 HEALTHCHECK 搭上了库 —— PG 抖一下会把还能跑的容器重启掉`,
      );
    }
  });

  it('入口都是 entrypoint.sh —— 迁移必须发生在 serve 之前', () => {
    for (const text of [root, bundle]) {
      assert.match(text, /^ENTRYPOINT \["\/usr\/local\/bin\/entrypoint\.sh"\]$/m);
    }
  });
});

describe('容器化：compose 与镜像的约定', () => {
  const compose = read('docker-compose.yml');

  it('DATABASE_URL 指 compose 里的 db 服务，不是 localhost', () => {
    assert.match(compose, /DATABASE_URL: postgres:\/\/[^@]+@db:5432\//);
  });

  it('库不映射到宿主机端口（只在 compose 网络里可见）', () => {
    const dbBlock = compose.slice(compose.indexOf('  db:'), compose.indexOf('  harness:'));
    assert.doesNotMatch(dbBlock, /^\s+ports:/m, 'db 服务把 5432 开到宿主机了');
  });

  it('PG 卷挂 /var/lib/postgresql（18+ 的挂载点上移）', () => {
    assert.match(compose, /- pgdata:\/var\/lib\/postgresql\n/);
    assert.doesNotMatch(compose, /pgdata:\/var\/lib\/postgresql\/data/);
  });

  it('两个必填项用 :? 拦住空值，而不是让容器带着空口令起来', () => {
    assert.match(compose, /POSTGRES_PASSWORD: \$\{POSTGRES_PASSWORD:\?/);
    assert.match(compose, /HARNESS_BOARD_KEY: \$\{HARNESS_BOARD_KEY:\?/);
  });
});
