import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import type { DatasetRun } from '../../src/evals/dataset/types.ts';
import { runCli as run, tmpProject } from '../support/cli.ts';
import { startFakeEndpoint } from '../support/fake-endpoint.ts';

/**
 * `harness dataset` 端到端：真子进程 + 假模型端点。
 *
 * 断言只有走出进程才看得见的事：退出码（0 / 1 / 2）、`--json` 的完整记录、
 * 采集记录落在读侧会去读的位置（`.workspace/datasets/<name>/runs/`），以及
 * 参数/数据集错误先于凭据检查报出来（不碰网络）。
 */

const NO_KEY = { ANTHROPIC_API_KEY: undefined, ANTHROPIC_BASE_URL: undefined };

function initProject(): string {
  const dir = tmpProject();
  const r = run(['init'], dir);
  assert.equal(r.code, 0, r.out);
  return dir;
}

function writeFile(root: string, rel: string, text: string): void {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text, 'utf8');
}

const DATASET_MD = [
  '---',
  'name: faq',
  'description: 常见问题',
  'task: 问：{{q}}',
  '---',
  '',
  '回答下面的问题。',
  '',
].join('\n');
const ROWS = 'key,q\nr1,你好\nr2,再见\n';

function seedDataset(dir: string): void {
  writeFile(dir, 'evals/datasets/faq/DATASET.md', DATASET_MD);
  writeFile(dir, 'evals/datasets/faq/rows.csv', ROWS);
  writeFile(
    dir,
    'evals/refund.md',
    '---\nname: refund\ndataset: faq\nexpect_ok: true\n---\n\n问：{{q}}\n',
  );
}

describe('harness dataset', () => {
  it('list / show 只读资产（不需要凭据）；无效目录与引用用例都列出来', () => {
    const dir = initProject();
    seedDataset(dir);
    writeFile(dir, 'evals/datasets/broken/DATASET.md', '---\nname: broken\n---\n');
    writeFile(dir, 'evals/datasets/notes.txt', '不是目录里的数据集文件\n');

    const list = run(['dataset', 'list', '--json'], dir, NO_KEY);
    assert.equal(list.code, 0, list.out);
    const parsed = JSON.parse(list.out) as {
      datasets: Array<{ name: string; rowCount: number; columns: string[] }>;
      invalid: Array<{ name: string }>;
      runs: unknown[];
      invalidRuns: unknown[];
    };
    assert.deepEqual(
      parsed.datasets.map((d) => [d.name, d.rowCount, d.columns]),
      [['faq', 2, ['key', 'q']]],
    );
    assert.deepEqual(
      parsed.invalid.map((i) => i.name),
      ['broken'],
    );
    assert.deepEqual(parsed.runs, []);

    const text = run(['dataset', 'list'], dir, NO_KEY);
    assert.equal(text.code, 0, text.out);
    assert.match(text.out, /数据集（1）/);
    assert.match(text.out, /faq {2}2 行/);
    assert.match(text.out, /无效数据集目录/);

    const show = run(['dataset', 'show', 'faq', '--json'], dir, NO_KEY);
    assert.equal(show.code, 0, show.out);
    const detail = JSON.parse(show.out) as {
      dataset: { name: string; rows: Array<{ key: string; cells: Record<string, string> }> };
      cases: string[];
      runs: unknown[];
    };
    assert.equal(detail.dataset.rows.length, 2);
    assert.equal(detail.dataset.rows[0]?.key, 'r1');
    assert.equal(detail.dataset.rows[0]?.cells.q, '你好');
    assert.deepEqual(detail.cases, ['refund']);
    assert.deepEqual(detail.runs, []);

    const shown = run(['dataset', 'show', 'faq'], dir, NO_KEY);
    assert.equal(shown.code, 0, shown.out);
    assert.match(shown.out, /task 模板：问：\{\{q\}\}/);
    assert.match(shown.out, /引用它的用例模板（1）：refund/);
    assert.match(shown.out, /源文件：evals\/datasets\/faq\/DATASET\.md/);

    const missing = run(['dataset', 'show', 'nope'], dir, NO_KEY);
    assert.equal(missing.code, 2, missing.out);
    assert.match(missing.out, /没有这个数据集：nope/);
    const badName = run(['dataset', 'show', 'bad.name'], dir, NO_KEY);
    assert.equal(badName.code, 2, badName.out);
    assert.match(badName.out, /数据集名/);
    const badSub = run(['dataset', 'bogus'], dir, NO_KEY);
    assert.equal(badSub.code, 2, badSub.out);
    assert.match(badSub.out, /dataset 没有子命令 "bogus"/);
    const noSub = run(['dataset'], dir, NO_KEY);
    assert.equal(noSub.code, 2, noSub.out);
    assert.match(noSub.out, /用法：harness dataset/);
  });

  it('run：--only 只采集指定行，--json 出完整记录，文件落在 .workspace/datasets/<name>/runs/', async () => {
    const dir = initProject();
    seedDataset(dir);
    const fake = await startFakeEndpoint();
    try {
      const env = { ANTHROPIC_BASE_URL: fake.url, ANTHROPIC_API_KEY: 'fake' };
      const r = run(['dataset', 'run', 'faq', '--only', 'r1', '--json'], dir, env);
      assert.equal(r.code, 0, r.out);
      const parsed = JSON.parse(r.out) as DatasetRun;
      assert.equal(parsed.status, 'done');
      assert.equal(parsed.stopReason, 'completed');
      assert.equal(parsed.dataset, 'faq');
      assert.match(parsed.id, /^ds-/);
      assert.deepEqual(parsed.rowKeys, ['r1']);
      assert.equal(parsed.rows.length, 1);
      assert.equal(parsed.rows[0]?.key, 'r1');
      assert.equal(parsed.rows[0]?.status, 'ok');
      assert.equal(parsed.rows[0]?.ok, true);
      assert.equal(parsed.rows[0]?.task, '问：你好');
      assert.ok((parsed.rows[0]?.output ?? '').length > 0);
      const file = join(dir, '.workspace', 'datasets', 'faq', 'runs', `${parsed.id}.json`);
      assert.ok(existsSync(file));
      const onDisk = JSON.parse(readFileSync(file, 'utf8')) as DatasetRun;
      assert.equal(onDisk.id, parsed.id);
      assert.equal(onDisk.rows.length, 1);

      // 全量采集：两行都跑；文本输出有逐行结果与落盘路径；随后 show/list 能看到历史采集
      const full = run(['dataset', 'run', 'faq'], dir, env);
      assert.equal(full.code, 0, full.out);
      assert.match(full.out, /数据集采集 ds-.* · faq · 状态 done/);
      assert.match(full.out, /行 r1 {2}ok/);
      assert.match(full.out, /行 r2 {2}ok/);
      assert.match(full.out, /采集记录已写入 \.workspace\/datasets\/faq\/runs\/ds-/);

      const listed = JSON.parse(run(['dataset', 'list', '--json'], dir, NO_KEY).out) as {
        runs: DatasetRun[];
      };
      assert.equal(listed.runs.length, 2);
      assert.ok(listed.runs.every((x) => x.status === 'done'));
      const detail = JSON.parse(run(['dataset', 'show', 'faq', '--json'], dir, NO_KEY).out) as {
        runs: DatasetRun[];
      };
      assert.equal(detail.runs.length, 2);
    } finally {
      fake.stop();
    }
  });

  it('参数错 / 数据集错退出码 2，且先于凭据检查（不碰网络）', async () => {
    const dir = initProject();
    seedDataset(dir);
    // 缺 task 的数据集：采集前置校验要能先报出来
    writeFile(dir, 'evals/datasets/bad/DATASET.md', '---\nname: bad\n---\n\n没写 task\n');
    writeFile(dir, 'evals/datasets/bad/rows.csv', 'key,q\nr1,1\n');
    const cases: { argv: string[]; re: RegExp }[] = [
      { argv: ['dataset', 'run'], re: /需要数据集名/ },
      { argv: ['dataset', 'run', 'bad.name'], re: /数据集名/ },
      { argv: ['dataset', 'run', 'nope'], re: /读不到数据集/ },
      {
        argv: ['dataset', 'run', 'faq', '--only', '没有这一行'],
        re: /没有匹配到数据集 "faq" 的任何行/,
      },
      { argv: ['dataset', 'run', 'faq', '--concurrency', '0'], re: /concurrency 必须是 ≥1 的整数/ },
      { argv: ['dataset', 'run', 'faq', '--retries', '-1'], re: /retries 必须是 ≥0 的整数/ },
      { argv: ['dataset', 'run', 'faq', '--timeout', '0'], re: /timeoutMs 必须是正数/ },
      { argv: ['dataset', 'run', 'faq', '--bogus'], re: /不认识|unknown|bogus/i },
      { argv: ['dataset', 'run', 'bad'], re: /task/ },
    ];
    for (const c of cases) {
      const r = run(c.argv, dir, NO_KEY);
      assert.equal(r.code, 2, `${c.argv.join(' ')} ⇒ ${r.out}`);
      assert.match(r.out, c.re);
      assert.doesNotMatch(r.out, /at Object\.<anonymous>/);
    }
    // 合法调用但缺凭据：退出码 1，报的是凭据而不是参数
    const noKey = run(['dataset', 'run', 'faq'], dir, {
      ANTHROPIC_API_KEY: undefined,
      ANTHROPIC_BASE_URL: undefined,
      DEEPSEEK_API_KEY: undefined,
    });
    assert.notEqual(noKey.code, 0, noKey.out);
    assert.match(noKey.out, /API_KEY|凭据|key/i);
  });

  it('行级失败不拖垮整次采集：端点一直 500 时行记失败、退出码 1、--json 仍给出逐行原因', async () => {
    const dir = initProject();
    seedDataset(dir);
    const fake = await startFakeEndpoint(['--fail-first', '50']);
    try {
      const env = { ANTHROPIC_BASE_URL: fake.url, ANTHROPIC_API_KEY: 'fake' };
      const r = run(
        ['dataset', 'run', 'faq', '--only', 'r1', '--retries', '0', '--json'],
        dir,
        env,
      );
      assert.equal(r.code, 1, r.out);
      const parsed = JSON.parse(r.out) as DatasetRun;
      assert.equal(parsed.status, 'failed');
      assert.equal(parsed.rows.length, 1);
      assert.equal(parsed.rows[0]?.status, 'failed');
      assert.ok(parsed.rows[0]?.error !== undefined);
      assert.ok(parsed.error !== undefined);
    } finally {
      fake.stop();
    }
  });
});
