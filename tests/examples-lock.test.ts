import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { discoverAssets } from '../src/assets/discover.js';
import {
  describeDrift,
  diffLock,
  driftIsEmpty,
  lockPath,
  readLock,
} from '../src/assets/lockfile.js';
import { loadConfig } from '../src/config/index.js';

/**
 * examples/ 下每个工程都必须带**一致的**资产锁。
 *
 * 为什么值得一条守卫：CI 里那条 lock 冒烟只跑 `init` 出来的临时工程（见
 * `.github/workflows/ci.yml`），于是 examples 里漏掉锁的工程永远查不出来。真实发生过
 * 两次：`billing-blind`（真实资产盲测，最有价值的那份）与 `rsi-knobs`（结构旋钮考场，
 * 资产**本来就是给人改的**，没有锁就分不清「改了」与「本来就长这样」）。
 *
 * 这里连一致性一起验，不只验文件存在：锁过期比没有锁更危险 —— 它看起来有保护。
 * 用的是 CLI `lock --check` 的同一组函数（`readLock` / `diffLock` / `driftIsEmpty`），
 * 所以两边不可能给出不同结论。
 */

const EXAMPLES = join(import.meta.dirname, '..', 'examples');

/** 有 `harness.config.json` 的目录才算一个工程（`examples/` 下还有纯素材目录）。 */
function projects(): string[] {
  return readdirSync(EXAMPLES, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(EXAMPLES, e.name, 'harness.config.json')))
    .map((e) => e.name)
    .sort();
}

describe('examples/ 的资产锁', () => {
  it('至少有一个工程（守卫别在空目录上假绿）', () => {
    assert.ok(projects().length > 0);
  });

  it('每个工程都有 harness.lock.json', () => {
    const missing = projects().filter((name) => !existsSync(lockPath(join(EXAMPLES, name))));
    assert.deepEqual(
      missing,
      [],
      `这些工程缺锁：${missing.join('、')} —— 跑 \`harness lock --root examples/<名>\` 补上`,
    );
  });

  it('锁与资产一致（改过资产没重写锁 ⇒ 红）', () => {
    const drifted: string[] = [];
    for (const name of projects()) {
      const root = join(EXAMPLES, name);
      const config = loadConfig(root);
      const set = discoverAssets({
        skills: config.skillsDir,
        agents: config.agentsDir,
        tools: config.toolsDir,
      });
      const drift = diffLock(readLock(lockPath(root)), set);
      if (!driftIsEmpty(drift)) drifted.push(`${name}：${describeDrift(drift)}`);
    }
    assert.deepEqual(drifted, [], `锁与资产不一致：\n${drifted.join('\n')}`);
  });
});
