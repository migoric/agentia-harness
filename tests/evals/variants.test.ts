import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadEvalCases } from '../../src/evals/case/load.ts';
import { parseCsv } from '../../src/evals/case/variants.ts';

/**
 * 参数化用例 —— 一条模板 × N 行数据。
 *
 * 钉三件事：展开后**下游看不到模板**（就是一批独立用例）、名字带主键（失败能定位到
 * 哪一行）、三种写法错误在加载期炸（列名拼错 / 主键重复 / 行列数不一致）——
 * 它们的共同坏症状都是「某几条用例静默变成永远失败或永远通过」。
 */

function evalProject(caseBody: string, files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-variants-'));
  const w = (rel: string, text: string): void => {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text, 'utf8');
  };
  w('evals/c.md', caseBody);
  for (const [rel, text] of Object.entries(files)) w(rel, text);
  return root;
}

function invalid(fn: () => unknown, pattern: RegExp): void {
  assert.throws(fn, (e: unknown) => {
    const err = e as { code?: string; message?: string };
    assert.equal(err.code, 'eval.invalid', `错误码应是 eval.invalid，实际 ${String(err.code)}`);
    assert.match(err.message ?? '', pattern);
    return true;
  });
}

describe('CSV 解析', () => {
  it('引号里的逗号不被切开，"" 转义成一个引号', () => {
    const rows = parseCsv('id,note\n1,"a,b"\n2,"他说""好"""\n', 't');
    assert.deepEqual(
      rows.map((r) => [r.key, r.cells.note]),
      [
        ['1', 'a,b'],
        ['2', '他说"好"'],
      ],
    );
  });

  it('CRLF 与尾随空行不当成数据行', () => {
    const rows = parseCsv('id,v\r\n1,x\r\n\r\n', 't');
    assert.equal(rows.length, 1);
  });

  it('空表头 / 重复表头 / 行列数不一致都拒绝', () => {
    invalid(() => parseCsv('id,\n1,2\n', 't'), /空列名/);
    invalid(() => parseCsv('id,id\n1,2\n', 't'), /重复/);
    invalid(() => parseCsv('id,v\n1\n', 't'), /有 1 列，表头是 2 列/);
    invalid(() => parseCsv('id,v\n,2\n', 't'), /第一列是空的/);
  });
});

describe('variants —— 展开', () => {
  const csv = 'orderId,amount\n42,99\n43,150\n';
  const template = [
    '---',
    'name: refund',
    'variants: data.csv',
    'seed: orders.{{orderId}}.status=paid',
    'expect_effects: orders.{{orderId}}.status=refunded',
    'expect_tool_args: [refund_order:{{orderId}}]',
    'expect_contains: 订单 {{orderId}} 已退款',
    '---',
    '把订单 {{orderId}} 退掉，金额 {{amount}}',
  ].join('\n');

  it('一行数据一条用例，名字带主键（失败时能直接看出是哪一行）', () => {
    const root = evalProject(template, { 'evals/data.csv': csv });
    const cases = loadEvalCases(join(root, 'evals'));
    assert.deepEqual(
      cases.map((c) => c.name),
      ['refund[42]', 'refund[43]'],
    );
    assert.equal(cases[0]?.path, `${join(root, 'evals/c.md')}#42`);
  });

  it('任务、断言、seed、effects 里的占位符全部替换', () => {
    const root = evalProject(template, { 'evals/data.csv': csv });
    const c = loadEvalCases(join(root, 'evals'))[0];
    assert.equal(c?.task, '把订单 42 退掉，金额 99');
    assert.deepEqual(c?.expect.contains, ['订单 42 已退款']);
    assert.deepEqual(c?.seed, [{ path: 'orders.42.status', value: 'paid' }]);
    assert.deepEqual(c?.expect.effects, [{ path: 'orders.42.status', value: 'refunded' }]);
    assert.deepEqual(c?.expect.toolArgs, [{ tool: 'refund_order', substring: '42' }]);
  });

  it('展开后的用例是**独立**的：改一条不影响另一条', () => {
    const root = evalProject(template, { 'evals/data.csv': csv });
    const [a, b] = loadEvalCases(join(root, 'evals'));
    assert.notEqual(a?.task, b?.task);
    assert.notEqual(a?.path, b?.path);
  });

  it('列名拼错 ⇒ 加载期报错（否则那一条会带着字面量占位符永远失败）', () => {
    const bad = template.replace('{{orderId}} 已退款', '{{orderID}} 已退款');
    const root = evalProject(bad, { 'evals/data.csv': csv });
    invalid(() => loadEvalCases(join(root, 'evals')), /列里不存在/);
  });

  it('主键重复 ⇒ 报错（展开后会变成两条同名用例）', () => {
    const root = evalProject(template, { 'evals/data.csv': 'orderId,amount\n42,1\n42,2\n' });
    invalid(() => loadEvalCases(join(root, 'evals')), /重复/);
  });

  it('只有表头没有数据行 ⇒ 报错（这条用例展开后一条都不剩）', () => {
    const root = evalProject(template, { 'evals/data.csv': 'orderId,amount\n' });
    invalid(() => loadEvalCases(join(root, 'evals')), /没有数据行/);
  });

  it('CSV 文件不存在 ⇒ 报错（不是静默当成「没有 variants」）', () => {
    const root = evalProject(template);
    invalid(() => loadEvalCases(join(root, 'evals')), /读不到 variants/);
  });
});

describe('variants —— 没写 variants 却用了占位符', () => {
  it('拒绝：那种断言是字面量，永远失败，而人只会以为模型没答对', () => {
    const root = evalProject(
      '---\nname: c\nexpect_contains: 订单 {{orderId}} 已退款\n---\n把订单 {{orderId}} 退掉\n',
    );
    invalid(() => loadEvalCases(join(root, 'evals')), /没有写 variants/);
  });

  it('不写占位符的普通用例不受影响', () => {
    const root = evalProject('---\nname: c\nexpect_contains: 结论\n---\n做点事\n');
    assert.equal(loadEvalCases(join(root, 'evals')).length, 1);
  });
});
