import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { loadConfig } from '../../src/config/index.ts';
import { holdRsiLock, withRsiLock, withRsiLockAsync } from '../../src/rsi/record/lock-guard.ts';
import { describeWorker } from '../../src/rsi/record/worker-lock.ts';

/**
 * 锁的三条出口：同步、异步、只拿不放。
 *
 * 这里的断言只有一条主线 —— **异常路径也必须还锁**。漏掉它的症状不是"报错"，
 * 而是「一次异常之后整个工作区再也开不了跑」（锁还挂在盘上，持有者早就退出了）。
 * 那种故障离原因很远，所以要用测试把它钉死，而不是靠每个入口自己记得写 finally。
 */

const dirs: string[] = [];

after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'lock-guard-'));
  dirs.push(root);
  writeFileSync(join(root, 'harness.config.json'), '{}');
  return root;
}

function lockFileIn(root: string): string | undefined {
  // 锁文件落在 .workspace/rsi/ 下；拿不到就说明已经还了
  const dir = join(root, '.workspace', 'rsi');
  try {
    return readdirSync(dir).find((n) => n.includes('lock'));
  } catch {
    return undefined;
  }
}

describe('withRsiLock · 异常也必须还锁', () => {
  it('正常返回：干活期间锁在，结束后消失', () => {
    const root = project();
    const config = loadConfig(root);

    const value = withRsiLock(config, 'test', () => {
      // 持锁期间别的进程应该看得见这把锁
      assert.equal(describeWorker(config).running, true);
      return 42;
    });

    assert.equal(value, 42);
    assert.equal(describeWorker(config).running, false);
    assert.equal(lockFileIn(root), undefined);
  });

  it('函数抛异常时锁同样被还掉（下一次还能拿到）', () => {
    const root = project();
    const config = loadConfig(root);

    assert.throws(() =>
      withRsiLock(config, 'test', () => {
        throw new Error('跑一半炸了');
      }),
    );
    assert.equal(describeWorker(config).running, false, '异常路径漏了 finally 就会卡在这里');

    // 关键断言：还能再拿一次。拿不到就等于"一次异常之后工作区永久锁死"
    assert.equal(
      withRsiLock(config, 'test-again', () => 'ok'),
      'ok',
    );
  });

  it('已经有活锁时拒绝，而不是排队等（归因比便利重要）', () => {
    const root = project();
    const config = loadConfig(root);
    const held = holdRsiLock(config, 'outer');
    try {
      assert.throws(() => withRsiLock(config, 'inner', () => 'never'));
    } finally {
      held.release();
    }
    assert.equal(describeWorker(config).running, false);
  });
});

describe('withRsiLockAsync · 长任务的心跳与释放', () => {
  it('异步任务结束后锁被还掉', async () => {
    const root = project();
    const config = loadConfig(root);

    const value = await withRsiLockAsync(config, 'test', async () => {
      assert.equal(describeWorker(config).running, true);
      return 'done';
    });

    assert.equal(value, 'done');
    assert.equal(describeWorker(config).running, false);
  });

  it('异步任务 reject 时也还锁（长任务失败最容易漏）', async () => {
    const root = project();
    const config = loadConfig(root);

    await assert.rejects(() =>
      withRsiLockAsync(config, 'test', async () => {
        throw new Error('轮次中途失败');
      }),
    );
    assert.equal(describeWorker(config).running, false);
    // 还能继续拿：证明不是"锁文件还在但判死"的模糊状态
    assert.equal(
      withRsiLock(config, 'after', () => 1),
      1,
    );
  });
});
