import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { judgeDraft, type RunReading } from '../../src/rsi/case/draft-reading.ts';

/**
 * 起草判据被拒时要能**定位到哪一步**。
 *
 * 这一块的失败方式也是安静的：原来 note 只有三种笼统结论，最后一种把
 * 「断言写过」与「修复没解决」压进同一个「或者」。于是 `rsi-blank` 那一轮
 * 绿 0/3 被读成「断言写过头」，人跑去改断言 —— 而真实原因是修复在采样下
 * 不稳（同一份资产，3 次里 1 次回到旧行为）。读错的代价是一次白跑。
 */

const red = (passed: number, samples: number, failures: string[]): RunReading => ({
  passed,
  samples,
  failures,
});
const green = (passed: number, samples: number, failures: string[]): RunReading => ({
  passed,
  samples,
  failures,
});

const NEW_ASSERT = '正文缺少 "已改期"';
const OLD_ASSERT = '外部状态 "bookings.B-204.date" 是 "2026-12-05"，期望 "2026-12-09"';

describe('judgeDraft：红绿双跑 → 可定位的结论', () => {
  it('红全败、绿全过 ⇒ 成立，且报出两侧的读数', () => {
    const v = judgeDraft(red(0, 3, [NEW_ASSERT]), green(3, 3, []));
    assert.equal(v.ok, true);
    assert.equal(v.stability, 'stable');
    assert.equal(v.blame, undefined);
    assert.match(v.note, /红绿双跑成立/);
    assert.match(v.note, /3\/3/);
  });

  it('修复前就通过 ⇒ 无判别力（不可能是断言写过头）', () => {
    const v = judgeDraft(red(3, 3, []), green(3, 3, []));
    assert.equal(v.ok, false);
    assert.equal(v.blame, 'powerless');
    assert.match(v.note, /没有判别力/);
  });

  it('绿 2/3、挂的是行为断言 ⇒ 修复不稳：先重跑，别先改断言', () => {
    const v = judgeDraft(red(0, 3, [NEW_ASSERT]), green(2, 3, [`${NEW_ASSERT}（1/3 次）`]), [
      'expect_contains: 已改期',
    ]);
    assert.equal(v.ok, false);
    assert.equal(v.blame, 'flaky');
    assert.equal(v.stability, 'flaky');
    assert.match(v.note, /修复不稳/);
    assert.match(v.note, /先重跑/);
  });

  it('绿 2/3、但行为断言全过、挂的只有文本断言 ⇒ 是措辞不稳，删掉那句而不是重跑', () => {
    // 第五个陌生工程的原样：`subs.SUB-2207.status=active` 3/3 全过，挂的只有
    // `expect_matches: 未(满|到)\s*7\s*天` —— 模型有时写「未满 7 天」、有时写「还没到」。
    // 判成「修复不稳、先重跑」的话，重跑一万次也不会绿。
    const v = judgeDraft(
      red(0, 3, ['正文不匹配 /未(满|到)s*7s*天/']),
      green(2, 3, ['正文不匹配 /未(满|到)s*7s*天/（2/3 次）']),
      ['expect_tool_counts: suspend_account:0', 'expect_matches: 未(满|到)s*7s*天'],
    );
    assert.equal(v.ok, false);
    assert.equal(v.blame, 'assertion');
    assert.match(v.note, /文本断言/);
    assert.match(v.note, /别重跑同一条/);
    assert.doesNotMatch(v.note, /先重跑确认/);
  });

  it('绿 0/3、失败的是红跑也失败过的那句 ⇒ 断言没过（不是回归）', () => {
    const v = judgeDraft(red(0, 3, [NEW_ASSERT]), green(0, 3, [NEW_ASSERT]));
    assert.equal(v.blame, 'assertion');
    assert.equal(v.stability, 'broken');
    assert.match(v.note, /新断言在修复后仍不成立/);
  });

  it('绿 0/3、失败的是红跑里没有的那句 ⇒ 修复引入回归', () => {
    const v = judgeDraft(red(0, 3, [NEW_ASSERT]), green(0, 3, [OLD_ASSERT]));
    assert.equal(v.blame, 'regression');
    assert.match(v.note, /不是断言的问题/);
  });

  it('两类都有 ⇒ mixed，并同时给出两个数目', () => {
    const v = judgeDraft(
      red(0, 3, [NEW_ASSERT]),
      green(0, 3, [`${NEW_ASSERT}（3/3 次）`, OLD_ASSERT]),
    );
    assert.equal(v.blame, 'mixed');
    assert.match(v.note, /新断言 1 条/);
    assert.match(v.note, /原断言 1 条/);
  });

  it('采样后缀不同不影响「是不是同一句」（红 2/3、绿 3/3 都是同一句）', () => {
    // 红跑 1/3 通过 ⇒ 失败句带「（2/3 次）」；绿跑全败 ⇒ 带「（3/3 次）」。
    // 不剥后缀就匹配不上，这句会被误判成「原断言挂了（回归）」—— 而它其实一直是同一条新断言
    const v = judgeDraft(
      red(1, 3, [`${NEW_ASSERT}（2/3 次）`]),
      green(0, 3, [`${NEW_ASSERT}（3/3 次）`]),
    );
    assert.equal(v.blame, 'assertion');
  });

  it('红跑失败但没带失败句 ⇒ 不崩，且不把空集合当证据', () => {
    const v = judgeDraft(red(0, 3, []), green(0, 3, [OLD_ASSERT]));
    assert.equal(v.ok, false);
    assert.equal(v.blame, 'regression');
  });

  it('参数化草稿有行不成立 ⇒ 断言不普适，不是修复不稳（重跑没用）', () => {
    // 2 行：1701 过、1702 不过。这与「同一行 2 次采样里 1 次过」在 samples/passed
    // 上长得一模一样，但动作相反 —— 前者改断言，后者重跑
    const v = judgeDraft(red(0, 1, ['[1701] 正文缺少 "已退款"']), {
      passed: 1,
      samples: 2,
      failures: ['[1702] 正文缺少 "已退款"'],
      rows: 2,
    });
    assert.equal(v.ok, false);
    assert.equal(v.stability, 'partial');
    assert.equal(v.blame, 'assertion');
    assert.match(v.note, /不普适/);
    assert.match(v.note, /重跑不会让它变绿/);
  });

  it('没有 rows 的读数按单行算（老 sidecar 兼容）', () => {
    const v = judgeDraft(red(0, 2, [NEW_ASSERT]), green(1, 2, [`${NEW_ASSERT}（1/2 次）`]));
    assert.equal(v.stability, 'flaky');
  });

  it('长失败句截断到一行能放下的长度', () => {
    const long = `正文缺少 "${'很长'.repeat(80)}"`;
    const v = judgeDraft(red(0, 3, [long]), green(0, 3, [long]));
    assert.ok(v.note.length < 200, `note 太长了：${v.note.length}`);
    assert.match(v.note, /…/);
  });
});
