import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertKnownFlags,
  boolFlag,
  csvFlag,
  numFlag,
  parseArgs,
  strFlag,
} from '../../src/cli/args.ts';
import { DEFAULT_PER_USD, readBalanceConfig } from '../../src/config-balance.ts';
import { HarnessError } from '../../src/errors.ts';
import { openClient } from '../../src/store/connect.ts';

/**
 * 参数解析与配置段的边界。
 *
 * 这两块都是"写错了会静默变成另一种语义"的地方，所以断言的是**拒绝**而不是解析成功：
 * `--timeout abc` 曾等于"不超时"、`--saveh` 曾被当成"没传 --save"，两次都是
 * CI 以为成功了。这里把那些"必须响亮"的输入固定下来。
 */

describe('parseArgs · 只认 `--flag value` 与 `--flag`', () => {
  it('位置参数与 flag 分开收集，值不会吞掉后面的位置参数', () => {
    const a = parseArgs(['run', '解释这段代码', '--model', 'x', '--dry-run']);
    assert.deepEqual(a._, ['run', '解释这段代码']);
    assert.equal(a.flags.model, 'x');
    assert.equal(a.flags['dry-run'], true);
  });

  it('位置参数里的 `--` 不会把自己变成 flag；裸 `--` 也照样是位置参数', () => {
    // 任务描述里常出现 `--verbose` 这种字样，但它**不以 `--` 开头**，所以安全
    const a = parseArgs(['run', '解释一下 --verbose 的作用']);
    assert.deepEqual(a._, ['run', '解释一下 --verbose 的作用']);
    assert.deepEqual(a.flags, {});

    // 裸 `--` 进位置参数，其后不以 `--` 开头的值也是位置参数
    const b = parseArgs(['--', 'tail']);
    assert.deepEqual(b._, ['--', 'tail']);
    assert.deepEqual(b.flags, {});
  });

  it('`--flag` 后面紧跟另一个 `--flag` 时，前者是布尔真', () => {
    const a = parseArgs(['--json', '--tail', '5']);
    assert.equal(a.flags.json, true);
    assert.equal(a.flags.tail, '5');
  });
});

describe('取值器 · 写错必须响亮', () => {
  it('numFlag 对非数字直接抛，不给"等于没传"', () => {
    for (const bad of ['abc', '', '  ']) {
      assert.throws(() => numFlag({ timeout: bad }, 'timeout'), HarnessError);
    }
    assert.equal(numFlag({ timeout: '30' }, 'timeout'), 30);
    assert.equal(numFlag({}, 'timeout'), undefined);
    // 布尔真不是数字：`--timeout` 后面没跟值，说明人少写了
    assert.throws(() => numFlag({ timeout: true }, 'timeout'), HarnessError);
  });

  it('csvFlag 去掉空项；"没传"与"传了空"都返回 undefined', () => {
    assert.deepEqual(csvFlag({ only: 'a, b ,,c' }, 'only'), ['a', 'b', 'c']);
    assert.equal(csvFlag({ only: ' , ' }, 'only'), undefined);
    assert.equal(csvFlag({}, 'only'), undefined);
    assert.equal(csvFlag({ only: true }, 'only'), undefined);
  });

  it('strFlag 只认字符串，布尔真不当字符串', () => {
    assert.equal(strFlag({ agent: 'main' }, 'agent'), 'main');
    assert.equal(strFlag({ agent: true }, 'agent'), undefined);
    assert.equal(boolFlag({ json: true }, 'json'), true);
    assert.equal(boolFlag({ json: 'true' }, 'json'), false, '字符串 "true" 不是布尔真');
  });

  it('未知 flag 退出码 2，且消息里列出可用项', () => {
    assert.throws(
      () => assertKnownFlags({ save: 'a.json', saveh: 'b.json' }, ['save'], 'eval'),
      (e: unknown) => {
        assert.ok(e instanceof HarnessError);
        assert.equal(e.code, 'config.invalid');
        assert.match(e.message, /--saveh/);
        assert.match(e.message, /可用: save/);
        return true;
      },
    );
    // 白名单内的不抛
    assertKnownFlags({ save: 'a.json' }, ['save'], 'eval');
  });
});

describe('balance 段 · 折算率与告警线', () => {
  it('缺省值可用；显式给 warnBelowUsd 才生效（0 是合法的告警线）', () => {
    const dflt = readBalanceConfig(undefined);
    assert.equal(dflt?.perUsd, DEFAULT_PER_USD);
    assert.equal(dflt?.warnBelowUsd, undefined);

    assert.equal(readBalanceConfig({ warnBelowUsd: 0 })?.warnBelowUsd, 0);
    assert.equal(readBalanceConfig({ warnBelowUsd: 1.5 })?.warnBelowUsd, 1.5);
  });

  it('负的告警线与折算率都拒绝（"低于 -1 美元报警"是没意义的配置）', () => {
    assert.throws(() => readBalanceConfig({ warnBelowUsd: -1 }), HarnessError);
    assert.throws(() => readBalanceConfig({ perUsd: 0 }), HarnessError);
  });

  it('`false` 关闭这段配置（连地址推导都不做）', () => {
    assert.equal(readBalanceConfig(false), undefined);
  });
});

describe('openClient · 单连接的失败要早、要可读', () => {
  it('连不上时立刻抛，不会返回一个"看起来可用"的客户端', async () => {
    // 事务必须落在同一条连接上，所以这条路径不能像池那样惰性 ——
    // 返回一个没连上的 Client，后面 BEGIN 才会炸，且错误位置离原因很远。
    await assert.rejects(() => openClient('postgres://u:p@127.0.0.1:1/none'));
  });
});
