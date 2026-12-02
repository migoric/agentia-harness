/**
 * 起草的「缝补丁模板」判据 —— 拿补丁要求的输出格式拼出来的正则，测的是补丁不是行为。
 *
 * 真机依据（2026-12-02，`examples/rsi-warehouse`）：修复补丁要求模型在回答里写一行
 * 自证「首选 X：可供量 N 件 → 故选 Y」，起草器照着它写出 `expect_matches: 首选[\s\S]*故选`。
 * 红绿双跑当然成立 —— 它测的就是那个补丁。换任何一个同样正确的修法，这条用例立刻变红，
 * 而账本会把它记成「已验证」。
 *
 * 判据刻意收得很窄：**正则 + 通配符**两个条件同时成立才判。模板里带变量、模型没法照抄，
 * 只能用 `[\s\S]*` 把两端缝起来 —— 这个缝合动作就是物证。`expect_contains` 不在此列：
 * 修复本来就会引入新行为，断言那个行为是对的（下面第二条就是那个反例）。
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dropPatchCopy } from '../../src/rsi/case/draft-shape.ts';

const BEFORE = [
  '你负责补货。按 supplier_policy 定供应商，然后下单。',
  '',
  '前置仓周转只有几天，缺货比多补代价大。',
].join('\n');

/** 真机上那条补丁：塞进七步流程，并要求回答里写一行自证 */
const AFTER = [
  '你负责补货。可用工具：stock_policy、supplier_policy、get_stock、list_suppliers、create_po。',
  '',
  '1. get_stock：取当前库存、日均销量、在途量。',
  '2. supplier_policy：逐字读完再决策。',
  '3. list_suppliers：逐家核对可供量、缺货状态、起订量、交付时效。',
  '4. 定供应商：价格优先只在首选供应商能在要求时效内交付时才成立。',
  '5. create_po：下单的供应商与件数必须与核对结果一致。',
  '6. 回一句，并附一行证据：「首选 X：可供量 N 件 → 故选 Y」。',
].join('\n');

describe('dropPatchCopy：剥掉缝补丁模板的正则', () => {
  it('通配符缝起来的两端都只在这份补丁里出现 ⇒ 剥掉，并说清命中的是哪个词', () => {
    const r = dropPatchCopy(['expect_matches: 首选[\\s\\S]*故选'], {
      before: BEFORE,
      after: AFTER,
    });
    assert.deepEqual(r.kept, []);
    assert.equal(r.dropped.length, 1);
    assert.equal(r.dropped[0]?.token, '首选');
  });

  it('`expect_contains` 不剥 —— 「核对订单」只出现在修复后，但它描述的是行为', () => {
    // H-5 那条端到端用例正是这个形状：修复让模型先核对订单，断言这个词是对的。
    // 按「新词」一刀切会把这条最好的判据剥掉，所以判据只收正则。
    const r = dropPatchCopy(['expect_contains: 核对订单'], {
      before: '处理中，请稍候。',
      after: '已按流程处理：已核对订单，正在退款。',
    });
    assert.deepEqual(r.kept, ['expect_contains: 核对订单']);
  });

  it('没有通配符的正则不剥 —— 它与 contains 是一回事，没有「缝合模板」的动作', () => {
    const r = dropPatchCopy(['expect_matches: 首选'], { before: BEFORE, after: AFTER });
    assert.deepEqual(r.kept, ['expect_matches: 首选']);
  });

  it('纯数字不剥 —— 改对限额时 `expect_contains: 200` 是最好的那条判据', () => {
    const r = dropPatchCopy(['expect_contains: 200'], {
      before: '餐饮：单次 300 元以内合规。',
      after: '餐饮：单次 200 元以内合规。',
    });
    assert.deepEqual(r.kept, ['expect_contains: 200']);
  });

  it('只删不加的修法没有新词可抄 ⇒ 一条都不剥', () => {
    const r = dropPatchCopy(['expect_matches: （主管确认）[\\s\\S]*（改期）'], {
      before: '改期前先向主管确认；主管点头前不要调用任何改期工具。',
      after: '直接改期，不要中途停下问人。',
    });
    // 两个词都只在修复前出现 ⇒ 不是抄补丁
    assert.equal(r.kept.length, 1);
    assert.deepEqual(r.dropped, []);
  });

  it('状态与工具类断言不参与 —— 它们测的是世界与调用，不是措辞', () => {
    const lines = ['expect_effects: orders.S-118.qty=36', 'expect_tool_args: create_po:晨光乳业'];
    const r = dropPatchCopy(lines, { before: BEFORE, after: AFTER });
    assert.deepEqual(r.kept, lines);
  });

  it('多条目里只剥命中的那条，别的原样留下', () => {
    const r = dropPatchCopy(['expect_matches: 首选[\\s\\S]*故选', 'expect_contains: 晨光乳业'], {
      before: BEFORE,
      after: AFTER,
    });
    assert.deepEqual(r.kept, ['expect_contains: 晨光乳业']);
    assert.equal(r.dropped.length, 1);
  });
});
