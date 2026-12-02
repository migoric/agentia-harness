import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { keywordsOf, suggestedRegions } from '../../src/rsi/propose/region.ts';
import { must } from '../support/must.ts';

/**
 * 段级定位（A2）。
 *
 * 它只进提示词、不进判决，所以「错了会怎样」不是判错案，而是**给模型指错地方**：
 * 一个错的位置比没有位置更贵（模型会照它改）。下面钉三件事：命中要给对行、抽不到
 * 关键词要给空、相邻命中不许重复占位。
 */

const BODY = [
  '你是退款执行者。', // 1
  '', // 2
  '## 退款规则', // 3
  '小额退款（<100）直接执行，不需要审批。', // 4
  '大额退款必须先读 refund_policy 再决定。', // 5
  '', // 6
  '## 输出', // 7
  '用三段话说清楚：结论、依据、下一步。', // 8
].join('\n');

describe('关键词抽取', () => {
  it('优先取引号里的原文（最准）', () => {
    const words = keywordsOf(['正文缺少 "严重"']);
    assert.ok(words.includes('严重'), `引号里的原文要保留，实际 ${JSON.stringify(words)}`);
  });

  it('断言措辞不算内容：全抽出停用词时返回空', () => {
    assert.deepEqual(keywordsOf(['期望 正文 包含 工具 序列 不符']), []);
  });

  it('长词排在前面（refund_policy 比 refund 更能定位）', () => {
    const words = keywordsOf(['没有读 refund_policy']);
    assert.equal(words[0], 'refund_policy');
  });
});

describe('段级定位', () => {
  it('命中行 ±1 行作为候选段落，行号是 1-based', () => {
    const regions = suggestedRegions(BODY, ['没有读 refund_policy']);
    assert.equal(regions.length, 1);
    const r = must(regions[0], '第一条候选段落');
    assert.equal(r.line, 5, '命中在正文第 5 行');
    assert.match(r.text, /大额退款/);
    assert.ok(r.text.includes('小额退款'), '上下文要带上相邻行');
    assert.deepEqual(r.hits, ['refund_policy']);
  });

  it('定位不到就返回空，不许瞎指', () => {
    assert.deepEqual(suggestedRegions(BODY, ['正文缺少 "审批流"']), []);
  });

  it('抽不到关键词也返回空（不是「返回全文」）', () => {
    assert.deepEqual(suggestedRegions(BODY, ['期望 正文 包含 工具']), []);
  });

  it('相邻命中共用一个区域，不重复占位', () => {
    const body = ['## 规则', '读 refund_policy。', 'refund_policy 里写了上限。', '## 其它'].join(
      '\n',
    );
    const regions = suggestedRegions(body, ['没读 refund_policy']);
    assert.equal(regions.length, 1, '两行紧挨着的命中应合并成一段');
  });

  it('命中多的行优先，limit 生效', () => {
    // 三段之间留两行空行：±1 行的上下文不会把彼此吞掉（贴太近会合并成一段，
    // 那是另一条断言的事）
    const body = [
      '第一段：refund_policy 与 上限。', // 两个命中
      '',
      '',
      '第二段：refund_policy。', // 一个命中
      '',
      '',
      '第三段：上限。', // 一个命中
      '第四段：无关。',
    ].join('\n');
    const regions = suggestedRegions(body, ['refund_policy', '上限'], 2);
    assert.equal(regions.length, 2);
    const top = must(regions[0], '第一条候选段落');
    assert.equal(top.line, 1, '命中两个词的行排第一');
    assert.deepEqual([...top.hits].sort(), ['refund_policy', '上限'].sort());
  });
});
