import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../../src/config/index.ts';
import {
  ALPHA,
  alphaForSequentialLook,
  sequentialAlphaSpent,
} from '../../src/evals/gate/significance.ts';
import { readSequential, reserveLook, sequentialPath } from '../../src/rsi/record/sequential.ts';

/**
 * 序贯 α 支出账本：`--watch` 的「第几次看」跨进程累计。
 * 此前重启就从第 1 次重新计，反复崩溃的 worker 每轮都用最宽的 α/2。
 */
function project() {
  const root = mkdtempSync(join(tmpdir(), 'harness-seq-'));
  mkdirSync(join(root, 'agents'), { recursive: true });
  writeFileSync(join(root, 'harness.config.json'), '{"model":"claude-opus-5"}');
  return loadConfig(root);
}

describe('序贯 α 支出函数', () => {
  it('第 k 次门槛 α/(k(k+1))，累计支出 α·k/(k+1) 恒 < α', () => {
    assert.equal(alphaForSequentialLook(0.05, 1), 0.025);
    assert.equal(alphaForSequentialLook(0.05, 2), 0.05 / 6);
    assert.equal(alphaForSequentialLook(0.05, 3), 0.05 / 12);
    let spent = 0;
    for (let k = 1; k <= 100; k++) {
      spent += alphaForSequentialLook(ALPHA, k);
      assert.ok(spent <= ALPHA + 1e-12, `第 ${k} 次后累计 ${spent} 超过 α`);
      assert.ok(Math.abs(spent - sequentialAlphaSpent(ALPHA, k)) < 1e-12);
    }
    assert.ok(sequentialAlphaSpent(ALPHA, 1_000_000) < ALPHA);
  });
});

describe('序贯账本（跨进程持久化）', () => {
  it('reserveLook 递增并落盘；新进程读回来接着数', () => {
    const config = project();
    assert.equal(readSequential(config).ledger.looks, 0);
    assert.equal(reserveLook(config, 1000).look, 1);
    assert.equal(reserveLook(config, 1001).look, 2);
    // 「重启」= 换一个 config 实例重新读盘
    const again = loadConfig(config.root);
    assert.equal(readSequential(again).ledger.looks, 2);
    assert.equal(reserveLook(again, 1002).look, 3);
  });

  it('坏文件：留存旧文件、从第 1 次起算，并把发生的事说出来', () => {
    const config = project();
    mkdirSync(join(config.workspaceDir, 'rsi'), { recursive: true });
    writeFileSync(sequentialPath(config), '{half', 'utf8');
    const r = reserveLook(config, 5000);
    assert.equal(r.look, 1);
    assert.match(String(r.note), /序贯账本读不出来/);
    const kept = readdirSync(join(config.workspaceDir, 'rsi')).filter((f) =>
      f.startsWith('sequential.json.corrupt-'),
    );
    assert.equal(kept.length, 1, '旧文件必须留存而不是覆盖掉');
  });
});
