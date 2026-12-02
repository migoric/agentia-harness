import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeError, HarnessError } from '../src/errors.js';

/**
 * `describeError` 的两种深度。
 *
 * 为什么值得单独一份：默认路径被 405 处抛出点共用（打一行），深读路径只在
 * `HARNESS_DEBUG=1` 时走 —— 后者**平时没人看**，所以它烂掉了也不会有人发现，
 * 直到某天容器里跑了十小时只剩一行「用例执行失败」。这里钉住的是「出事后现场还在」。
 */
describe('describeError', () => {
  it('默认只给一行：带 code，不带栈', () => {
    const e = new HarnessError('run.failed', '用例执行失败', new TypeError('x 不是函数'));
    const line = describeError(e);
    assert.equal(line, '[run.failed] 用例执行失败');
    assert.ok(!line.includes('\n'), '默认不该换行');
  });

  it('默认对裸 Error 只给 message（不带名字前缀）', () => {
    assert.equal(describeError(new TypeError('炸了')), '炸了');
    assert.equal(describeError('一个字符串'), '一个字符串');
    assert.equal(describeError(42), '42');
  });

  it('deep 展开 detail 里的原始异常，并逐层标「由:」', () => {
    const inner = new HarnessError('eval.invalid', 'expect_matches 不是合法正则: (', undefined);
    const outer = new HarnessError('run.failed', '用例执行失败', inner);
    const text = describeError(outer, true);
    assert.match(text, /^\[run\.failed\] 用例执行失败/);
    assert.match(text, /\n {2}由: \[eval\.invalid\] expect_matches 不是合法正则: \(/);
  });

  it('deep 打出栈帧（有 "at " 开头的行）', () => {
    const text = describeError(new HarnessError('run.failed', 'x', new TypeError('boom')), true);
    assert.match(text, /\n\s+at /, '深读必须能看到栈帧');
  });

  it('detail 是裸 Error 时打出它的 name 与 message', () => {
    const text = describeError(
      new HarnessError('store.unavailable', '连不上', new RangeError('端口越界')),
      true,
    );
    assert.match(text, /由: RangeError: 端口越界/);
  });

  it('detail 是字符串或对象时照样打出来（对象走 JSON）', () => {
    assert.match(
      describeError(new HarnessError('config.invalid', 'x', 'apiKey 缺失'), true),
      /由: apiKey 缺失/,
    );
    assert.match(
      describeError(new HarnessError('config.invalid', 'x', { field: 'endpoint' }), true),
      /由: \{"field":"endpoint"\}/,
    );
  });

  it('detail 里循环引用不抛（退回 String）', () => {
    const loop: Record<string, unknown> = { name: 'loop' };
    loop['self'] = loop;
    const text = describeError(new HarnessError('config.invalid', 'x', loop), true);
    assert.match(text, /由: /, '哪怕打不出 JSON 也不能抛');
  });

  it('长 detail 截断并标出原长（响应体不能淹掉日志）', () => {
    const text = describeError(new HarnessError('run.failed', 'x', 'a'.repeat(1000)), true);
    assert.match(text, /…（1000 字符）/);
    // 栈本身也有几十行，所以量的是「最长的连续 a」而不是整段长度
    const longest = Math.max(...(text.match(/a+/g) ?? []).map((s) => s.length));
    assert.ok(longest <= 400, `detail 应截到 400 字符，实际 ${longest}`);
  });

  it('原因链超过 6 层就截断，不会无限展开', () => {
    let e: unknown = new Error('最深');
    for (let i = 0; i < 10; i++) e = new HarnessError('run.failed', `第 ${i} 层`, e);
    const text = describeError(e, true);
    assert.match(text, /原因链更深，已截断/);
    assert.equal((text.match(/^ {2,}由: /gm) ?? []).length, 5, '6 层 = 1 个根 + 5 个「由」');
  });

  it('detail 同时进标准库的 cause（外部工具不用认我们的约定）', () => {
    const inner = new TypeError('底层原因');
    const e = new HarnessError('run.failed', 'x', inner);
    assert.equal(e.cause, inner);
    assert.equal(e.detail, inner);
  });

  it('没有 detail 时不设 cause（不制造一个 undefined 的 cause）', () => {
    const e = new HarnessError('run.failed', 'x');
    assert.equal('cause' in e, false);
  });
});
