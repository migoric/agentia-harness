import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scriptedClient } from '@migor/agentia';
import { discoverAssets } from '../../src/assets/discover.ts';
import { loadConfig } from '../../src/config/index.ts';
import { buildArms, normalizeBenchParams } from '../../src/evals/bench/params.ts';
import { runBenchmark } from '../../src/evals/bench/run.ts';
import { bestArmOf, percentile } from '../../src/evals/bench/score.ts';
import {
  benchDir,
  benchReportName,
  isSafeBenchId,
  parseBenchRun,
  readBenchRun,
  readBenchRuns,
  writeBenchRun,
} from '../../src/evals/bench/store.ts';
import type { BenchRun } from '../../src/evals/bench/types.ts';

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

function project(cases = true, backup = false): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-bench-'));
  const files: Record<string, string> = {
    '.env': 'ANTHROPIC_API_KEY=sk-fake\n',
    'harness.config.json': JSON.stringify({ model: 'claude-x' }),
    'agents/main.md': '---\nname: main\ndescription: 主 agent\n---\n你是执行者。\n',
  };
  if (backup) {
    files['agents/backup.md'] = '---\nname: backup\ndescription: 备选 agent\n---\n你是备选。\n';
  }
  if (cases) {
    files['evals/a.md'] = '---\nname: a\ntags: [t1]\nexpect_contains: A\n---\n任务 a\n';
    files['evals/b.md'] = '---\nname: b\ntags: [t1, t2]\nexpect_contains: B\n---\n任务 b\n';
  }
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text, 'utf8');
  }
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

describe('benchmark 参数与 arm 构建', () => {
  it('归一化：缺省为空对象；逗号字符串/数组都收，去重保序', () => {
    assert.deepEqual(normalizeBenchParams({}), {});
    assert.deepEqual(
      normalizeBenchParams({
        models: 'm1, m2, m1',
        only: ['a', ' b ', 'a'],
        repeat: 3,
        concurrency: 2,
        retries: 0,
        timeoutMs: 1500,
        judge: ' judge-model ',
      }),
      {
        models: ['m1', 'm2'],
        only: ['a', 'b'],
        repeat: 3,
        concurrency: 2,
        retries: 0,
        timeoutMs: 1500,
        judge: 'judge-model',
      },
    );
    assert.deepEqual(normalizeBenchParams({ agent: ' main ' }), { agent: 'main' });
  });

  it('非法输入一律响亮（config.invalid + 说清是哪个键）', () => {
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ bogus: 1 }, /不认识 "bogus"/],
      [{ models: [] }, /models 不能是空列表/],
      [{ models: ['ok', ''] }, /models 里每一项/],
      [{ models: ['m1', 'm2', 'm3', 'm4', 'm5'], agents: ['a', 'b', 'c'] }, /arm 太多了/],
      [{ agents: ['a'], agent: 'b' }, /只能给一个/],
      [{ repeat: 0 }, /repeat/],
      [{ concurrency: 1.5 }, /concurrency/],
      [{ retries: -1 }, /retries/],
      [{ timeoutMs: 0 }, /timeoutMs/],
      [{ judge: true }, /judge 在跑分里只能是模型名/],
      [{ judge: '  ' }, /judge 必须是非空字符串/],
      [{ agent: 42 }, /agent 必须是非空字符串/],
    ];
    for (const [raw, pattern] of bad) {
      assert.throws(
        () => normalizeBenchParams(raw),
        (e: unknown) =>
          e instanceof Error &&
          (e as { code?: string }).code === 'config.invalid' &&
          pattern.test(e.message),
        JSON.stringify(raw),
      );
    }
  });

  it('buildArms：models × agents 笛卡尔积；缺省仍产出单臂（当前配置）', () => {
    const fb = { model: 'claude-x', agent: 'main' };
    assert.deepEqual(buildArms({}, fb), [{ id: 'arm-1', label: 'main · claude-x' }]);
    assert.deepEqual(buildArms({ models: ['m1', 'm2'] }, fb), [
      { id: 'arm-1', label: 'm1', model: 'm1' },
      { id: 'arm-2', label: 'm2', model: 'm2' },
    ]);
    assert.deepEqual(buildArms({ agents: ['main', 'backup'] }, fb), [
      { id: 'arm-1', label: 'main', agent: 'main' },
      { id: 'arm-2', label: 'backup', agent: 'backup' },
    ]);
    assert.deepEqual(buildArms({ agent: 'main' }, fb), [
      { id: 'arm-1', label: 'main', agent: 'main' },
    ]);
    assert.deepEqual(buildArms({ models: ['m1'], agents: ['main', 'backup'] }, fb), [
      { id: 'arm-1', label: 'main · m1', model: 'm1', agent: 'main' },
      { id: 'arm-2', label: 'backup · m1', model: 'm1', agent: 'backup' },
    ]);
    assert.throws(
      () =>
        buildArms(
          { models: ['1', '2', '3', '4', '5'], agents: ['a', 'b', 'c'] },
          { model: 'x', agent: 'y' },
        ),
      /arm 太多了/,
    );
  });
});

describe('runBenchmark：多臂 scorecard', () => {
  it('两臂同台：逐臂跑 runSuite、报告落盘、记录带用例矩阵与分片、bestArm 归通过率最高臂', async () => {
    const root = project();
    const { config, assets } = fixture(root);
    const client = scriptedClient([
      async () => endTurn('A ok'), // arm-1 · a 采样 1 通过
      async () => endTurn('A ok'), // arm-1 · a 采样 2 通过
      async () => endTurn('nope'), // arm-1 · b 采样 1 失败
      async () => endTurn('nope'), // arm-1 · b 采样 2 失败
      async () => endTurn('A ok'), // arm-2 · a 采样 1 通过
      async () => endTurn('A ok'), // arm-2 · a 采样 2 通过
      async () => endTurn('B ok'), // arm-2 · b 采样 1 通过
      async () => endTurn('B ok'), // arm-2 · b 采样 2 通过
    ]);
    const progress: string[] = [];
    const run = await runBenchmark({
      config,
      assets,
      params: { models: ['m1', 'm2'], repeat: 2 },
      requestedBy: 'tester',
      runId: 'bench-test-1',
      client,
      onProgress: (m) => progress.push(m),
    });
    assert.equal(run.status, 'done');
    assert.equal(run.stopReason, 'completed');
    assert.equal(run.bestArm, 'arm-2');
    assert.deepEqual(run.cases, ['a', 'b']);
    assert.equal(run.caseFingerprint.length > 0, true);
    assert.equal(run.assetFingerprint, assets.fingerprint);
    assert.deepEqual(progress, ['跑分 1/2：m1', '跑分 2/2：m2']);
    assert.equal(run.results.length, 2);

    const [r1, r2] = run.results;
    assert.ok(r1 && r2);
    assert.equal(r1.status, 'ok');
    assert.equal(r1.model, 'm1');
    assert.equal(r1.passed, 1);
    assert.equal(r1.total, 2);
    assert.equal(r1.passRate, 0.5);
    assert.equal(typeof r1.passRateLow, 'number');
    assert.equal(typeof r1.passRateHigh, 'number');
    assert.equal(r1.costKnown, false, '脚本客户端没有定价：成本是未知而不是 0');
    assert.equal(r1.cases[0]?.samples, 2);
    assert.equal(r1.cases[0]?.passedSamples, 2);
    assert.equal(r1.cases[1]?.samples, 2);
    assert.equal(r1.cases[1]?.passedSamples, 0);
    assert.ok(r1.passRateHigh !== undefined && r1.passRateHigh > r1.passRate);
    assert.equal(typeof r1.p50Ms, 'number');
    assert.equal(typeof r1.p95Ms, 'number');
    assert.equal(r1.maxMs, Math.max(...r1.cases.map((c) => c.durationMs)));
    assert.deepEqual(
      r1.cases.map((c) => [c.name, c.passed]),
      [
        ['a', true],
        ['b', false],
      ],
    );
    assert.deepEqual(r1.cases[0]?.tags, ['t1']);
    assert.deepEqual(r1.tags, [
      { tag: 't1', total: 2, passed: 1, passRate: 0.5 },
      { tag: 't2', total: 1, passed: 0, passRate: 0 },
    ]);
    assert.equal(r2.passRate, 1);
    assert.equal(r2.passed, 2);

    // 每臂报告落到标准 reports 目录，文件内容带各自被覆盖后的模型名
    const file = benchReportName('bench-test-1', 'arm-1');
    assert.equal(r1.report, file);
    const reportPath = join(root, '.workspace', 'reports', file);
    assert.ok(existsSync(reportPath));
    const armReport = JSON.parse(readFileSync(reportPath, 'utf8')) as {
      model?: string;
      passed: number;
      total: number;
    };
    assert.equal(armReport.model, 'm1');
    assert.equal(armReport.total, 2);
    assert.equal(armReport.passed, 1);

    // 落盘的记录能读回，形状与返回值一致
    const stored = readBenchRun(config, 'bench-test-1');
    assert.deepEqual(stored, run);
    assert.deepEqual(
      readBenchRuns(config).runs.map((r) => r.id),
      ['bench-test-1'],
    );
    assert.equal(readBenchRuns(config).invalid.length, 0);
  });

  it('agents 轴：同模型下换 agent（报告 agent 字段不同），both 时标签是「agent · model」', async () => {
    const root = project(true, true);
    const { config, assets } = fixture(root);
    const client = scriptedClient([
      async () => endTurn('A'),
      async () => endTurn('B'),
      async () => endTurn('A'),
      async () => endTurn('B'),
    ]);
    const run = await runBenchmark({
      config,
      assets,
      params: { models: ['m9'], agents: ['main', 'backup'] },
      requestedBy: 'tester',
      runId: 'bench-test-2',
      client,
    });
    assert.equal(run.status, 'done');
    assert.deepEqual(
      run.arms.map((a) => a.label),
      ['main · m9', 'backup · m9'],
    );
    assert.equal(run.results[0]?.model, 'm9');
    assert.match(run.results[0]?.agent ?? '', /^main@/);
    assert.match(run.results[1]?.agent ?? '', /^backup@/);
    assert.ok(run.results[1]?.cases.every((c) => c.passed));
  });

  it('取消：预中止信号 ⇒ 所有臂 cancelled、状态 cancelled、不写任何臂报告', async () => {
    const root = project();
    const { config, assets } = fixture(root);
    const ac = new AbortController();
    ac.abort();
    const run = await runBenchmark({
      config,
      assets,
      params: { models: ['m1', 'm2'] },
      requestedBy: 'tester',
      runId: 'bench-test-3',
      client: scriptedClient([async () => endTurn('A')]),
      signal: ac.signal,
    });
    assert.equal(run.status, 'cancelled');
    assert.equal(run.stopReason, 'cancelled');
    assert.equal(run.bestArm, undefined);
    assert.deepEqual(
      run.results.map((r) => [r.id, r.status]),
      [
        ['arm-1', 'cancelled'],
        ['arm-2', 'cancelled'],
      ],
    );
    assert.deepEqual(run.results[0]?.cases, []);
    assert.equal(existsSync(join(root, '.workspace', 'reports')), false);
    assert.equal(readBenchRun(config, 'bench-test-3')?.status, 'cancelled');
  });

  it('臂失败不拖垮其它臂：不存在的 agent 记 failed 与原因，另一臂照常跑并拿 bestArm', async () => {
    const root = project();
    const { config, assets } = fixture(root);
    const client = scriptedClient([async () => endTurn('A'), async () => endTurn('B')]);
    const run = await runBenchmark({
      config,
      assets,
      params: { agents: ['ghost', 'main'] },
      requestedBy: 'tester',
      runId: 'bench-test-4',
      client,
    });
    assert.equal(run.status, 'done');
    assert.equal(run.results[0]?.status, 'failed');
    assert.match(run.results[0]?.error ?? '', /找不到 agent 资产 "ghost"/);
    assert.equal(run.results[1]?.status, 'ok');
    assert.equal(run.bestArm, 'arm-2');
    // 全部臂都失败 ⇒ run 失败，error 带上第一臂的原因
    const allFail = await runBenchmark({
      config,
      assets,
      params: { agents: ['ghost'] },
      requestedBy: 'tester',
      runId: 'bench-test-5',
      client: scriptedClient([]),
    });
    assert.equal(allFail.status, 'failed');
    assert.equal(allFail.stopReason, 'error');
    assert.match(allFail.error ?? '', /ghost/);
  });

  it('多 agent 工程不给 agents/agent 轴 ⇒ 提前抛 config.invalid（不让每臂各失败一次）', async () => {
    const root = project(true, true);
    const { config, assets } = fixture(root);
    await assert.rejects(
      () =>
        runBenchmark({
          config,
          assets,
          params: {},
          requestedBy: 'tester',
          runId: 'bench-test-multi',
          client: scriptedClient([]),
        }),
      (e: unknown) =>
        e instanceof Error &&
        (e as { code?: string }).code === 'config.invalid' &&
        /工程有 2 个 agent（backup, main）/.test(e.message),
    );
  });

  it('only 收窄用例集；没有用例或 only 不匹配 ⇒ 抛 eval.invalid（退出码 2 的用法错）', async () => {
    const root = project();
    const { config, assets } = fixture(root);
    const run = await runBenchmark({
      config,
      assets,
      params: { only: ['b'] },
      requestedBy: 'tester',
      runId: 'bench-test-6',
      client: scriptedClient([async () => endTurn('B')]),
    });
    assert.deepEqual(run.cases, ['b']);
    assert.equal(run.results[0]?.total, 1);
    await assert.rejects(
      () =>
        runBenchmark({
          config,
          assets,
          params: { only: ['nope'] },
          requestedBy: 'tester',
          runId: 'bench-test-7',
          client: scriptedClient([]),
        }),
      /--only 没有匹配到任何用例/,
    );
    const empty = project(false);
    const f = fixture(empty);
    await assert.rejects(
      () =>
        runBenchmark({
          ...f,
          params: {},
          requestedBy: 'tester',
          runId: 'bench-test-8',
          client: scriptedClient([]),
        }),
      /没有用例/,
    );
  });
});

describe('benchmark 记录落盘与读取', () => {
  it('percenctile / bestArm 口径：空 ⇒ undefined；同率比成本、再比 p95', () => {
    assert.equal(percentile([], 0.5), undefined);
    assert.equal(percentile([10], 0.95), 10);
    assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.5), 5);
    assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95), 10);
    assert.equal(bestArmOf([]), undefined);
    const arm = (id: string, passRate: number, costUsd: number, p95Ms: number) => ({
      id,
      label: id,
      model: id,
      agent: 'main@1',
      status: 'ok' as const,
      total: 1,
      passed: 1,
      passRate,
      costUsd,
      costKnown: true,
      tokens: 1,
      p95Ms,
      cases: [],
    });
    assert.equal(bestArmOf([arm('a', 0.5, 0.01, 10), arm('b', 0.8, 0.5, 10)]), 'b');
    assert.equal(bestArmOf([arm('a', 0.8, 0.05, 10), arm('b', 0.8, 0.01, 10)]), 'b');
    assert.equal(bestArmOf([arm('a', 0.8, 0.01, 9), arm('b', 0.8, 0.01, 20)]), 'a');
    assert.equal(
      bestArmOf([{ ...arm('f', 1, 0, 0), status: 'failed' as const }, arm('a', 0.1, 1, 1)]),
      'a',
    );
  });

  it('读取侧容错：坏 JSON / 缺字段进 invalid，点文件与非 .json 忽略，非法 id 不读不写', () => {
    const root = project();
    const { config } = fixture(root);
    assert.deepEqual(readBenchRuns(config), { dir: benchDir(config), runs: [], invalid: [] });
    assert.equal(readBenchRun(config, 'nope'), null);

    const dir = benchDir(config);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.DS_Store'), 'x', 'utf8');
    writeFileSync(join(dir, 'note.txt'), 'x', 'utf8');
    writeFileSync(join(dir, 'broken.json'), '{not json', 'utf8');
    writeFileSync(join(dir, 'shape.json'), JSON.stringify({ id: 'x' }), 'utf8');

    const base: BenchRun = {
      id: 'bench-ok',
      createdAt: '2026-12-16T00:00:00.000Z',
      requestedBy: 'tester',
      status: 'done',
      params: {},
      caseFingerprint: 'fp',
      assetFingerprint: 'afp',
      cases: ['a'],
      arms: [],
      results: [],
    };
    assert.equal(writeBenchRun(config, base), true);
    assert.equal(writeBenchRun(config, { ...base, id: '../bad' }), false);
    assert.equal(isSafeBenchId('../bad'), false);
    assert.equal(isSafeBenchId('a..b'), false);
    assert.equal(parseBenchRun(null), null);
    assert.equal(parseBenchRun({ ...base, status: 'weird' }), null);
    assert.equal(parseBenchRun({ ...base, arms: 'x' }), null);
    assert.equal(parseBenchRun({ ...base, params: [] }), null);
    assert.equal(parseBenchRun({ ...base, createdAt: 1 }), null);
    assert.equal(parseBenchRun(base)?.id, 'bench-ok');

    const listed = readBenchRuns(config);
    assert.deepEqual(
      listed.runs.map((r) => r.id),
      ['bench-ok'],
    );
    assert.equal(listed.invalid.length, 2);
    assert.deepEqual(listed.invalid.map((i) => i.name).sort(), ['broken.json', 'shape.json']);
    assert.equal(readBenchRun(config, 'bench-ok')?.cases[0], 'a');
    // 直接覆盖成超限大小：读侧拒绝而不是读进内存
    const big = join(dir, 'bench-big.json');
    writeFileSync(big, 'x'.repeat(8 * 1024 * 1024 + 1), 'utf8');
    assert.equal(readBenchRun(config, 'bench-big'), null);
  });
});
