import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { effectsFromFailures, withEffectFallback } from '../../src/rsi/case/draft-shape.ts';

/**
 * `omission` 的状态断言兜底。
 *
 * 这一块的失败方式全是**安静的**：补错值（引号没剥 ⇒ 断言永远不成立）、把采样的
 * 「（2/3 次）」当成值的一部分、或者在没有外部状态失败时瞎补一条。三者都不会报错，
 * 只会让绿跑稳定失败，然后被读成「模型改不好」。
 */

describe('从失败句子还原 expect_effects', () => {
  it('字符串值：剥掉 show() 的引号', () => {
    assert.deepEqual(
      effectsFromFailures(['外部状态 "bookings.B-204.date" 是 "2026-12-05"，期望 "2026-12-09"']),
      ['expect_effects: bookings.B-204.date=2026-12-09'],
    );
  });

  it('采样读数后缀「（2/3 次）」不算值的一部分', () => {
    assert.deepEqual(
      effectsFromFailures(['外部状态 "invoices.I-1.status" 是 "unpaid"，期望 "paid"（2/3 次）']),
      ['expect_effects: invoices.I-1.status=paid'],
    );
  });

  it('数字值原样写（不加引号）', () => {
    assert.deepEqual(effectsFromFailures(['外部状态 "orders.7.count" 是 1，期望 3']), [
      'expect_effects: orders.7.count=3',
    ]);
  });

  it('不是外部状态的失败 ⇒ 空（不猜）', () => {
    assert.deepEqual(effectsFromFailures(['正文缺少 "严重"', '工具序列不符']), []);
  });

  it('「外部状态里没有」不算期望值（那是 seed 缺键，不是判据）', () => {
    assert.deepEqual(
      effectsFromFailures(['外部状态里没有 "a.b"（工具桩没写过这个键，或 seed 里也没给）']),
      [],
    );
  });
});

describe('兜底只在 omission 且缺状态断言时发生', () => {
  const failures = ['外部状态 "a.b" 是 1，期望 2'];

  it('omission 且只有文本/工具断言 ⇒ 补一条 effects', () => {
    const out = withEffectFallback('omission', ['expect_contains: 好了'], failures);
    assert.deepEqual(out, ['expect_contains: 好了', 'expect_effects: a.b=2']);
  });

  it('已有 effects ⇒ 不重复补', () => {
    assert.deepEqual(withEffectFallback('omission', ['expect_effects: a.b=2'], failures), [
      'expect_effects: a.b=2',
    ]);
  });

  it('非 omission ⇒ 原样（wrong_answer 的判据本来就是文本）', () => {
    assert.deepEqual(withEffectFallback('wrong_answer', ['expect_contains: 好了'], failures), [
      'expect_contains: 好了',
    ]);
  });

  it('补不出来 ⇒ 原样（交给形状校验拒，不瞎补）', () => {
    assert.deepEqual(withEffectFallback('omission', ['expect_contains: 好了'], ['正文缺少 "x"']), [
      'expect_contains: 好了',
    ]);
  });
});
