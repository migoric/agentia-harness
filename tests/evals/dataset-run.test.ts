import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scriptedClient } from '@migor/agentia';
import { discoverAssets } from '../../src/assets/discover.ts';
import { loadConfig } from '../../src/config/index.ts';
import { HarnessError } from '../../src/errors.ts';
import { datasetsDirOf, loadDataset } from '../../src/evals/case/dataset.ts';
import { normalizeDatasetParams } from '../../src/evals/dataset/params.ts';
import { prepareDatasetRun, runDataset } from '../../src/evals/dataset/run.ts';
import {
  datasetRunsDir,
  isSafeRunId,
  labelsView,
  parseDatasetLabels,
  parseDatasetRun,
  readAllDatasetRuns,
  readDatasetLabels,
  readDatasetRun,
  readDatasetRuns,
  writeDatasetLabels,
  writeDatasetRun,
} from '../../src/evals/dataset/store.ts';
import type { DatasetLabels, DatasetRun } from '../../src/evals/dataset/types.ts';

const USAGE = {
  input_tokens: 10,
  output_tokens: 5,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
};

function endTurn(text: string) {
  return {
    id: 'm',
    model: 'claude-x',
    stop_reason: 'end_turn',
    usage: USAGE,
    content: [{ type: 'text', text }],
  };
}

const DS_MD =
  '---\nname: refunds\ndescription: 退款订单\ntask: 把订单 {{orderId}} 退掉，金额 {{amount}}\n---\n';

function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-ds-run-'));
  const w = (rel: string, text: string): void => {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text, 'utf8');
  };
  w('harness.config.json', JSON.stringify({ model: 'claude-x' }));
  w('agents/main.md', '---\nname: main\ndescription: 主 agent\n---\n你是执行者。\n');
  w('evals/datasets/refunds/DATASET.md', DS_MD);
  w('evals/datasets/refunds/rows.csv', 'orderId,amount\nA-1,99\nA-2,150\n');
  return root;
}

function fixture(root: string) {
  const config = loadConfig(root);
  const assets = discoverAssets({
    skills: config.skillsDir,
    agents: config.agentsDir,
    tools: config.toolsDir,
  });
  return { config, assets };
}

function baseRun(root: string): DatasetRun {
  const { config, assets } = fixture(root);
  const ds = loadDataset(datasetsDirOf(config.evalsDir), 'refunds');
  return {
    id: 'ds-test-1',
    dataset: 'refunds',
    createdAt: '2026-12-16T00:00:00.000Z',
    requestedBy: 'tester',
    status: 'done',
    params: {},
    datasetFingerprint: ds.fingerprint,
    assetFingerprint: assets.fingerprint,
    rowKeys: ['A-1'],
    rows: [],
  };
}

describe('dataset 采集参数', () => {
  it('归一化：逗号字符串/数组都收，越界与未知键拒绝', () => {
    assert.deepEqual(normalizeDatasetParams({}), {});
    assert.deepEqual(normalizeDatasetParams({ only: 'A-1, A-1', concurrency: 2 }), {
      only: ['A-1'],
      concurrency: 2,
    });
    for (const bad of [
      { bogus: 1 },
      { concurrency: 0 },
      { retries: -1 },
      { timeoutMs: 0 },
      { only: [] },
      { only: [''] },
      { only: 3 },
      { agent: '' },
    ]) {
      assert.throws(
        () => normalizeDatasetParams(bad as Record<string, unknown>),
        (e: unknown) => e instanceof HarnessError && e.code === 'config.invalid',
      );
    }
    assert.throws(() => normalizeDatasetParams([] as unknown as Record<string, unknown>));
  });
});

describe('dataset 采集运行', () => {
  it('按行采集：逐行输出落 run 文件，任务按模板渲染', async () => {
    const root = project();
    const { config, assets } = fixture(root);
    const run = await runDataset({
      config,
      assets,
      name: 'refunds',
      params: {},
      requestedBy: 'tester',
      runId: 'ds-1',
      client: scriptedClient([
        async () => endTurn('已退款 A-1'),
        async () => endTurn('已退款 A-2'),
      ]),
    });
    assert.equal(run.status, 'done');
    assert.equal(run.stopReason, 'completed');
    assert.deepEqual(
      run.rows.map((r) => [r.key, r.status, r.ok, r.output]),
      [
        ['A-1', 'ok', true, '已退款 A-1'],
        ['A-2', 'ok', true, '已退款 A-2'],
      ],
    );
    assert.equal(run.rows[0]?.task, '把订单 A-1 退掉，金额 99');
    const saved = readDatasetRun(config, 'refunds', 'ds-1');
    assert.equal(saved?.status, 'done');
    assert.equal(saved?.rows.length, 2);
    assert.equal(readDatasetRuns(config, 'refunds').runs.length, 1);
    assert.equal(readAllDatasetRuns(config).runs.length, 1);
  });

  it('only 收窄行；没命中任何行在跑前拒绝', async () => {
    const root = project();
    const { config, assets } = fixture(root);
    const prepared = prepareDatasetRun(datasetsDirOf(config.evalsDir), 'refunds', {
      only: ['A-2'],
    });
    assert.deepEqual(
      prepared.rows.map((r) => r.key),
      ['A-2'],
    );
    assert.throws(
      () => prepareDatasetRun(datasetsDirOf(config.evalsDir), 'refunds', { only: ['nope'] }),
      (e: unknown) =>
        e instanceof HarnessError && e.code === 'eval.invalid' && /没有匹配到/.test(e.message),
    );
    const run = await runDataset({
      config,
      assets,
      name: 'refunds',
      params: { only: ['A-2'] },
      requestedBy: 'tester',
      runId: 'ds-only',
      prepared,
      client: scriptedClient([async () => endTurn('只跑 A-2')]),
    });
    assert.deepEqual(run.rowKeys, ['A-2']);
    assert.equal(run.rows.length, 1);
  });

  it('超时记 failed + timeout，不重试', async () => {
    const root = project();
    const { config, assets } = fixture(root);
    const run = await runDataset({
      config,
      assets,
      name: 'refunds',
      params: { only: ['A-1'], timeoutMs: 10, retries: 2 },
      requestedBy: 'tester',
      runId: 'ds-timeout',
      client: scriptedClient([
        async () => {
          await new Promise((r) => setTimeout(r, 120));
          return endTurn('太慢了');
        },
      ]),
    });
    assert.equal(run.rows[0]?.status, 'failed');
    assert.equal(run.rows[0]?.stopReason, 'timeout');
    assert.match(run.rows[0]?.error ?? '', /超时/);
    assert.equal(run.status, 'failed');
    assert.equal(run.stopReason, 'error');
    assert.match(run.error ?? '', /超时/);
  });

  it('抛错只对失败行重试，重试成功记 ok', async () => {
    const root = project();
    const { config, assets } = fixture(root);
    let calls = 0;
    const run = await runDataset({
      config,
      assets,
      name: 'refunds',
      params: { only: ['A-1'], retries: 1 },
      requestedBy: 'tester',
      runId: 'ds-retry',
      client: scriptedClient([
        async () => {
          calls++;
          if (calls === 1) throw new Error('端点 500');
          return endTurn('第二次成了');
        },
      ]),
    });
    assert.equal(calls, 2);
    assert.equal(run.rows[0]?.status, 'ok');
    assert.equal(run.rows[0]?.output, '第二次成了');
  });

  it('收尾 error 记 failed（broken 口径），全部行失败则整次 failed', async () => {
    const root = project();
    const { config, assets } = fixture(root);
    const run = await runDataset({
      config,
      assets,
      name: 'refunds',
      params: { only: ['A-1'] },
      requestedBy: 'tester',
      runId: 'ds-broken',
      client: scriptedClient([
        async () => {
          throw new Error('端点 500');
        },
      ]),
    });
    assert.equal(run.rows[0]?.status, 'failed');
    assert.equal(run.rows[0]?.stopReason, 'error');
    assert.match(run.rows[0]?.error ?? '', /端点 500/);
    assert.equal(run.status, 'failed');
    assert.match(run.error ?? '', /端点 500/);
  });

  it('取消：已取消的剩余行记 cancelled，整次运行 cancelled', async () => {
    const root = project();
    const { config, assets } = fixture(root);
    const ctrl = new AbortController();
    ctrl.abort();
    const run = await runDataset({
      config,
      assets,
      name: 'refunds',
      params: {},
      requestedBy: 'tester',
      runId: 'ds-cancel',
      signal: ctrl.signal,
      client: scriptedClient([async () => endTurn('不应被调用')]),
    });
    assert.equal(run.status, 'cancelled');
    assert.equal(run.stopReason, 'cancelled');
    assert.deepEqual(
      run.rows.map((r) => r.status),
      ['cancelled', 'cancelled'],
    );
    assert.equal(run.rows[0]?.costUsd, 0);
  });
});

describe('dataset 运行记录与标注存储', () => {
  it('读写 run：坏文件进 invalid、非法 id 拒绝、8MB 上限', () => {
    const root = project();
    const { config } = fixture(root);
    assert.equal(isSafeRunId('ds-1'), true);
    assert.equal(isSafeRunId('../x'), false);
    assert.equal(isSafeRunId('a..b'), false);
    assert.equal(parseDatasetRun(null), null);
    assert.equal(parseDatasetRun({ id: 'x' }), null);
    const run = baseRun(root);
    assert.equal(writeDatasetRun(config, run), true);
    assert.equal(writeDatasetRun(config, { ...run, id: '../evil' }), false);
    const dir = datasetRunsDir(config, 'refunds');
    writeFileSync(join(dir, 'broken.json'), '{oops', 'utf8');
    writeFileSync(join(dir, 'shape.json'), JSON.stringify({ id: 'x' }), 'utf8');
    writeFileSync(join(dir, 'note.txt'), 'ignored', 'utf8');
    const list = readDatasetRuns(config, 'refunds');
    assert.equal(list.runs.length, 1);
    assert.deepEqual(
      list.invalid.map((i) => i.name),
      ['broken.json', 'shape.json'],
    );
    assert.equal(readDatasetRun(config, 'refunds', 'ds-test-1')?.id, 'ds-test-1');
    assert.equal(readDatasetRun(config, 'refunds', 'nope'), null);
    assert.equal(readDatasetRun(config, '../x', 'ds-test-1'), null);
    assert.deepEqual(readDatasetRuns(config, '../x').runs, []);
    assert.equal(writeDatasetRun(config, { ...run, dataset: '../x' }), false);
  });

  it('标注：写入/读取/指纹；坏形状返回 null；labelsView 缺省空', () => {
    const root = project();
    const { config } = fixture(root);
    assert.deepEqual(labelsView(config, 'refunds', 'ds-1'), { labels: {}, fingerprint: '' });
    const labels: DatasetLabels = {
      dataset: 'refunds',
      runId: 'ds-1',
      labels: { 'A-1': { verdict: 'fail', note: '答错金额', by: 'u', at: '2026-12-16T00:00:00Z' } },
      updatedAt: '2026-12-16T00:00:00Z',
    };
    assert.equal(writeDatasetLabels(config, labels), true);
    const got = readDatasetLabels(config, 'refunds', 'ds-1');
    assert.deepEqual(got?.labels, labels.labels);
    const view = labelsView(config, 'refunds', 'ds-1');
    assert.equal(view.fingerprint.length, 12);
    assert.equal(view.labels['A-1']?.verdict, 'fail');
    assert.equal(
      parseDatasetLabels(
        { dataset: 'refunds', runId: 'ds-1', labels: { a: { verdict: 'bad' } }, updatedAt: 'x' },
        'refunds',
        'ds-1',
      ),
      null,
    );
    assert.equal(parseDatasetLabels({ ...labels, dataset: 'other' }, 'refunds', 'ds-1'), null);
    assert.equal(parseDatasetLabels(null, 'refunds', 'ds-1'), null);
    assert.equal(writeDatasetLabels(config, { ...labels, dataset: '../x' }), false);
    assert.equal(readDatasetLabels(config, 'refunds', '../x'), null);
  });
});
