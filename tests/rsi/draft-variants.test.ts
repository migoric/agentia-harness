import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { placeholderize, rowSpecificProblem } from '../../src/rsi/case/draft-variants.ts';

const facts = {
  columns: ['id', 'amount'],
  rows: [
    { key: 'A-201', cells: { id: 'A-201', amount: '250' } },
    { key: 'A-202', cells: { id: 'A-202', amount: '900' } },
  ],
};

describe('placeholderize：把这一行独有的值换成 {{列名}}', () => {
  it('effects 断言里的单号被占位符化（真机那条被拒的草稿）', () => {
    const fix = placeholderize(['expect_effects: expenses.A-201.status=pending'], facts, 'A-201');
    assert.deepEqual(fix.assertions, ['expect_effects: expenses.{{id}}.status=pending']);
    assert.deepEqual(fix.replaced, [{ from: 'A-201', to: '{{id}}' }]);
  });

  it('金额同样被替换（它也是这一行独有的）', () => {
    const fix = placeholderize(['expect_contains: 250 元超出限额'], facts, 'A-201');
    assert.deepEqual(fix.assertions, ['expect_contains: {{amount}} 元超出限额']);
  });

  it('多行共有的值不替换 —— 换了会让那些行失去判别力', () => {
    const shared = {
      columns: ['id', 'kind'],
      rows: [
        { key: 'A-1', cells: { id: 'A-1', kind: '餐饮' } },
        { key: 'A-2', cells: { id: 'A-2', kind: '餐饮' } },
      ],
    };
    const fix = placeholderize(['expect_contains: 餐饮'], shared, 'A-1');
    assert.deepEqual(fix.assertions, ['expect_contains: 餐饮']);
    assert.deepEqual(fix.replaced, []);
  });

  it('没有这一行时原样返回（不猜）', () => {
    const fix = placeholderize(['expect_effects: x.A-201.y=z'], facts, '不存在');
    assert.deepEqual(fix.replaced, []);
  });

  it('占位符化之后 rowSpecificProblem 不再报同一句', () => {
    const line = 'expect_effects: expenses.A-201.status=pending';
    assert.match(rowSpecificProblem([line], facts, 'A-201') ?? '', /写死了/);
    const fix = placeholderize([line], facts, 'A-201');
    assert.equal(rowSpecificProblem(fix.assertions, facts, 'A-201'), undefined);
  });
});
