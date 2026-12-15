import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { BenchRun } from '../../src/evals/bench/types.ts';
import { runCli as run, tmpProject } from '../support/cli.ts';
import { startFakeEndpoint } from '../support/fake-endpoint.ts';

/**
 * `harness benchmark` 端到端：真子进程 + 假模型端点。
 *
 * 断言三件只有走出进程才看得见的事：退出码（0 = 至少一臂跑成 / 2 = 参数错 / 1 = 全臂失败）、
 * `--json` 能让脚本拿到完整记录、以及记录与报告**落在读侧会去读的位置**。
 */

function initProject(): string {
  const dir = tmpProject();
  const r = run(['init'], dir);
  assert.equal(r.code, 0, r.out);
  return dir;
}

const NO_KEY = { ANTHROPIC_API_KEY: undefined, ANTHROPIC_BASE_URL: undefined };

describe('harness benchmark', () => {
  it('--models 两臂同台：--json 出完整记录，榜与每臂报告落盘，退出码 0', async () => {
    const dir = initProject();
    const fake = await startFakeEndpoint();
    try {
      const env = { ANTHROPIC_BASE_URL: fake.url, ANTHROPIC_API_KEY: 'fake' };
      const r = run(['benchmark', '--models', 'm1,m2', '--json'], dir, env);
      assert.equal(r.code, 0, r.out);
      const parsed = JSON.parse(r.out) as BenchRun;
      assert.equal(parsed.status, 'done');
      assert.equal(parsed.stopReason, 'completed');
      assert.equal(parsed.arms.length, 2);
      assert.deepEqual(
        parsed.arms.map((a) => a.label),
        ['m1', 'm2'],
      );
      assert.equal(parsed.results.length, 2);
      for (const arm of parsed.results) {
        assert.equal(arm.status, 'ok', arm.error);
        assert.ok(arm.total > 0);
        assert.ok(
          existsSync(join(dir, '.workspace', 'reports', `bench--${parsed.id}--${arm.id}.json`)),
          `臂报告应落在标准报告目录：${arm.id}`,
        );
      }
      assert.ok(parsed.bestArm === 'arm-1' || parsed.bestArm === 'arm-2');
      assert.ok(existsSync(join(dir, '.workspace', 'benchmarks', `${parsed.id}.json`)));
      assert.equal(
        readdirSync(join(dir, '.workspace', 'benchmarks')).filter((f) => f.endsWith('.json'))
          .length,
        1,
      );

      // 非 JSON 模式：给人看的榜 —— 有表头、有最佳、有落盘路径
      const text = run(['benchmark', '--models', 'm1,m2', '--only', 'example'], dir, env);
      assert.equal(text.code, 0, text.out);
      assert.match(text.out, /名次/);
      assert.match(text.out, /最佳：/);
      assert.match(text.out, /跑分记录已写入 \.workspace\/benchmarks\/bench-/);
      assert.match(text.out, /m1/);
      assert.match(text.out, /m2/);
    } finally {
      fake.stop();
    }
  });

  it('参数错退出码 2，且先于凭据检查（不碰网络）', () => {
    const dir = initProject();
    const cases: { argv: string[]; re: RegExp }[] = [
      { argv: ['benchmark', '--repeat', '0'], re: /repeat 必须是 ≥1 的整数/ },
      { argv: ['benchmark', '--timeout', 'abc'], re: /--timeout 需要数字/ },
      { argv: ['benchmark', '--judge'], re: /--judge 需要模型名/ },
      {
        argv: ['benchmark', '--agents', 'main', '--agent', 'main', '--models', 'm1'],
        re: /agent 与 agents 只能给一个/,
      },
      { argv: ['benchmark', '--only', '没有这一条'], re: /--only 没有匹配到任何用例/ },
    ];
    for (const c of cases) {
      const r = run(c.argv, dir, NO_KEY);
      assert.equal(r.code, 2, `${c.argv.join(' ')} ⇒ ${r.out}`);
      assert.match(r.out, c.re);
      assert.doesNotMatch(r.out, /at Object\.<anonymous>/);
    }
  });

  it('多 agent 工程：不给 agents/agent 报 2，给了 agents 才同台', async () => {
    const dir = initProject();
    writeFileSync(
      join(dir, 'agents', 'backup.md'),
      '---\nname: backup\nversion: 1\ndescription: 备份 agent\ntools: [example]\n---\n\n备用。\n',
      'utf8',
    );
    const fake = await startFakeEndpoint();
    try {
      const env = { ANTHROPIC_BASE_URL: fake.url, ANTHROPIC_API_KEY: 'fake' };
      const refused = run(['benchmark', '--models', 'm1'], dir, NO_KEY);
      assert.equal(refused.code, 2, refused.out);
      assert.match(refused.out, /工程有 2 个 agent/);
      assert.match(refused.out, /agents/);

      const r = run(['benchmark', '--models', 'm1', '--agents', 'main,backup', '--json'], dir, env);
      assert.equal(r.code, 0, r.out);
      const parsed = JSON.parse(r.out) as BenchRun;
      assert.deepEqual(
        parsed.arms.map((a) => a.label),
        ['main · m1', 'backup · m1'],
      );
      assert.deepEqual(
        parsed.results.map((x) => x.status),
        ['ok', 'ok'],
      );
    } finally {
      fake.stop();
    }
  });
});
