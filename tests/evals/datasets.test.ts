import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  datasetsDirOf,
  listDatasets,
  loadDataset,
  parseDataset,
  readDatasetSource,
  renderDatasetMd,
  renderDatasetTask,
  summarizeDataset,
} from '../../src/evals/case/dataset.ts';
import { loadCaseTextExpanded, loadEvalCases } from '../../src/evals/case/load.ts';
import { caseSetFingerprint } from '../../src/evals/types.ts';
import { renderDraft } from '../../src/rsi/case/draft-file.ts';
import { variantFacts } from '../../src/rsi/case/draft-variants.ts';

/**
 * 数据集资产层 —— `evals/datasets/<name>/{DATASET.md,rows.csv}` 与用例 `dataset:` 引用。
 *
 * 钉五件事：模板 × 行展开与 `variants` 同语义（名字带主键、占位符替换）、数据坏形态在
 * 加载期炸（缺 task / 未知占位符 / 主键重复 / 空表 / 缺文件）、数据行变化进用例集指纹、
 * `variants` 与 `dataset` 互斥、RSI 起草对 dataset 模板同样可读可写。
 */

function project(caseBody: string, files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-dataset-'));
  const w = (rel: string, text: string): void => {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text, 'utf8');
  };
  w('evals/c.md', caseBody);
  for (const [rel, text] of Object.entries(files)) w(rel, text);
  return root;
}

const DS_MD =
  '---\nname: refunds\ndescription: 退款订单样本\ntask: 把订单 {{orderId}} 退掉，金额 {{amount}}\n---\n\n人工备注\n';
const DS_ROWS = 'orderId,amount\nA-1,99\nA-2,150\n';

function invalid(fn: () => unknown, pattern: RegExp): void {
  assert.throws(fn, (e: unknown) => {
    const err = e as { code?: string; message?: string };
    assert.equal(err.code, 'eval.invalid', `错误码应是 eval.invalid，实际 ${String(err.code)}`);
    assert.match(err.message ?? '', pattern);
    return true;
  });
}

describe('数据集解析与校验', () => {
  it('读 DATASET.md + rows.csv：列、行、任务模板、指纹与备注', () => {
    const ds = parseDataset('refunds', DS_MD, DS_ROWS);
    assert.equal(ds.name, 'refunds');
    assert.equal(ds.description, '退款订单样本');
    assert.equal(ds.notes, '人工备注');
    assert.deepEqual(ds.columns, ['orderId', 'amount']);
    assert.equal(ds.rows.length, 2);
    assert.match(ds.fingerprint, /^[0-9a-f]{12}$/);
    const second = ds.rows[1];
    assert.ok(second !== undefined);
    assert.equal(renderDatasetTask(ds, second), '把订单 A-2 退掉，金额 150');
    assert.equal(summarizeDataset(ds).rowCount, 2);
  });

  it('renderDatasetMd 可回读（含需要引号的值）', () => {
    const text = renderDatasetMd({
      name: 'refunds',
      description: '含 # 的说明',
      task: '处理订单 {{orderId}} 并回复',
      notes: '正文',
    });
    const ds = parseDataset('refunds', text, DS_ROWS);
    assert.equal(ds.description, '含 # 的说明');
    assert.equal(ds.task, '处理订单 {{orderId}} 并回复');
    assert.equal(ds.notes, '正文');
  });

  it('坏形态在加载期拒绝', () => {
    invalid(() => parseDataset('refunds', '---\nname: other\ntask: x\n---\n', DS_ROWS), /不一致/);
    invalid(() => parseDataset('refunds', '---\nname: refunds\n---\n', DS_ROWS), /缺少 task/);
    invalid(
      () => parseDataset('refunds', '---\nname: refunds\ntask: x\nbogus: 1\n---\n', DS_ROWS),
      /不认识的 DATASET\.md 字段/,
    );
    invalid(
      () => parseDataset('refunds', '---\nname: refunds\ntask: 订单 {{missing}}\n---\n', DS_ROWS),
      /不在 rows\.csv 的列里/,
    );
    invalid(
      () =>
        parseDataset('refunds', '---\nname: refunds\ntask: 订单 {{orderId}}\n---\n', 'orderId\n'),
      /没有数据行/,
    );
    invalid(
      () =>
        parseDataset(
          'refunds',
          '---\nname: refunds\ntask: 订单 {{orderId}}\n---\n',
          'orderId\nA-1\nA-1\n',
        ),
      /重复/,
    );
    invalid(() => parseDataset('bad name', '---\ntask: x\n---\n', DS_ROWS), /数据集名/);
    invalid(() => parseDataset('refunds', '---\ntask: x\n', DS_ROWS), /frontmatter/);
    invalid(() => renderDatasetMd({ name: 'r', task: '第一行\n第二行' }), /不能换行/);
  });

  it('loadDataset / listDatasets：缺失与坏目录进 invalid', () => {
    const root = project('', {
      'evals/datasets/refunds/DATASET.md': DS_MD,
      'evals/datasets/refunds/rows.csv': DS_ROWS,
      'evals/datasets/broken/DATASET.md': '---\nname: broken\n---\n',
      'evals/datasets/broken/rows.csv': DS_ROWS,
    });
    const dir = datasetsDirOf(join(root, 'evals'));
    const list = listDatasets(dir);
    assert.deepEqual(
      list.datasets.map((d) => d.name),
      ['refunds'],
    );
    assert.deepEqual(
      list.invalid.map((i) => i.name),
      ['broken'],
    );
    assert.equal(loadDataset(dir, 'refunds').rows.length, 2);
    invalid(() => loadDataset(dir, 'nope'), /读不到数据集/);
    invalid(() => loadDataset(dir, '../x'), /数据集名/);
    assert.equal(readDatasetSource(dir, 'nope'), null);
    assert.equal(readDatasetSource(dir, 'refunds')?.rowsText, DS_ROWS);
    assert.deepEqual(listDatasets(join(root, 'evals', 'no-such')).datasets, []);
  });
});

describe('用例 dataset: 引用展开', () => {
  const template = [
    '---',
    'name: refund',
    'dataset: refunds',
    'expect_contains: 订单 {{orderId}} 已退款',
    '---',
    '把订单 {{orderId}} 退掉，金额 {{amount}}',
  ].join('\n');

  it('一行数据一条用例：名字带主键、占位符替换、模板身份带 dataset', () => {
    const root = project(template, {
      'evals/datasets/refunds/DATASET.md': DS_MD,
      'evals/datasets/refunds/rows.csv': DS_ROWS,
    });
    const cases = loadEvalCases(join(root, 'evals'));
    assert.deepEqual(
      cases.map((c) => c.name),
      ['refund[A-1]', 'refund[A-2]'],
    );
    const first = cases[0];
    assert.ok(first !== undefined);
    assert.equal(first.task, '把订单 A-1 退掉，金额 99');
    assert.deepEqual(first.expect.contains, ['订单 A-1 已退款']);
    assert.equal(first.dataset, 'refunds');
    assert.deepEqual(first.template, {
      name: 'refund',
      path: join(root, 'evals', 'c.md'),
      key: 'A-1',
      dataset: 'refunds',
    });
    assert.equal(first.path, `${join(root, 'evals', 'c.md')}#A-1`);
  });

  it('数据行变化进入用例集指纹（改值、增删行都会变）', () => {
    const fpOf = (rows: string): string => {
      const root = project(template, {
        'evals/datasets/refunds/DATASET.md': DS_MD,
        'evals/datasets/refunds/rows.csv': rows,
      });
      return caseSetFingerprint(loadEvalCases(join(root, 'evals')));
    };
    const base = fpOf(DS_ROWS);
    assert.notEqual(fpOf('orderId,amount\nA-1,99\nA-2,151\n'), base);
    assert.notEqual(fpOf('orderId,amount\nA-1,99\nA-2,150\nA-3,10\n'), base);
    assert.equal(fpOf(DS_ROWS), base);
  });

  it('dataset 与 variants 互斥；非法名与缺失数据集在加载期报错', () => {
    const both = template.replace('dataset: refunds', 'dataset: refunds\nvariants: data.csv');
    const root = project(both, {
      'evals/datasets/refunds/DATASET.md': DS_MD,
      'evals/datasets/refunds/rows.csv': DS_ROWS,
    });
    invalid(() => loadEvalCases(join(root, 'evals')), /只能写一个/);
    const badName = template.replace('dataset: refunds', 'dataset: ../evil');
    invalid(() => loadCaseTextExpanded(badName, join(root, 'evals', 'c.md')), /数据集名/);
    const missing = template.replace('dataset: refunds', 'dataset: nope');
    invalid(() => loadCaseTextExpanded(missing, join(root, 'evals', 'c.md')), /读不到数据集/);
  });

  it('占位符列不存在时报错并指出数据源', () => {
    const bad = template.replace('{{amount}}', '{{amountX}}');
    const root = project(bad, {
      'evals/datasets/refunds/DATASET.md': DS_MD,
      'evals/datasets/refunds/rows.csv': DS_ROWS,
    });
    invalid(
      () => loadEvalCases(join(root, 'evals')),
      /dataset "refunds" 的 rows\.csv 的列里不存在/,
    );
  });

  it('加载校验也能按显式 datasetsDir 解析（自定义 evals 目录名）', () => {
    const root = project(template, {
      'custom/evals/datasets/refunds/DATASET.md': DS_MD,
      'custom/evals/datasets/refunds/rows.csv': DS_ROWS,
    });
    const cases = loadCaseTextExpanded(
      template,
      join(root, 'custom', 'evals', 'c.md'),
      datasetsDirOf(join(root, 'custom', 'evals')),
    );
    assert.equal(cases.length, 2);
  });
});

describe('RSI 起草对 dataset 模板的兼容', () => {
  it('variantFacts 读数据集行，renderDraft 写 dataset: 名字而不是绝对路径', () => {
    const tpl =
      '---\nname: refund\ndataset: refunds\nexpect_ok: true\n---\n把订单 {{orderId}} 退掉，金额 {{amount}}\n';
    const root = project(tpl, {
      'evals/datasets/refunds/DATASET.md': DS_MD,
      'evals/datasets/refunds/rows.csv': DS_ROWS,
    });
    const base = loadEvalCases(join(root, 'evals'))[0];
    assert.ok(base !== undefined);
    assert.equal(base.template?.dataset, 'refunds');
    const dir = datasetsDirOf(join(root, 'evals'));
    // 模拟 loadCaseFile：未展开模板
    const facts = variantFacts(
      { ...base, name: 'refund', task: 'x', path: join(root, 'evals', 'c.md'), expect: {} },
      dir,
    );
    assert.deepEqual(facts.columns, ['orderId', 'amount']);
    assert.equal(facts.rows.length, 2);
    const draft = renderDraft(
      {
        ...base,
        name: 'refund',
        task: '把订单 {{orderId}} 退掉，金额 {{amount}}',
        path: join(root, 'evals', 'c.md'),
        expect: {},
      },
      ['expect_contains: 已退款'],
      { split: false },
    );
    assert.match(draft, /^dataset: refunds$/m);
    assert.doesNotMatch(draft, /variants:/);
  });
});
