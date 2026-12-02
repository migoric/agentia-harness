import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scriptedClient } from '@migor/agentia';
import { discoverAssets } from '../../src/assets/discover.ts';
import { loadConfig } from '../../src/config/index.ts';
import { runSuite } from '../../src/evals/run/run.ts';

/**
 * 预算的**逐条中断点**（`RunSuiteOptions.shouldContinue`）。
 *
 * 为什么单独一份：这条链路此前是「进入验证之前查一次」，于是 `--max-cost 0.01`
 * 在一个 20 条用例的工程上能实花 0.5 —— 闸看起来在，实际只在最外面一层。
 * 这里的断言钉的是「真的没跑」：`skipped` 有数、`total` 变小、模型客户端少被调。
 *
 * 中断点选在**用例边界**（不是采样中间）是刻意的：一条用例跑一半停下，那半批样本
 * 与其它用例的口径不再一致，报告反而更不能读。所以这个文件测的是「整条跳过」。
 */

const USAGE = {
  input_tokens: 10,
  output_tokens: 5,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
};

function endTurn(text: string) {
  return {
    id: 'm',
    model: 'claude-opus-5',
    stop_reason: 'end_turn',
    usage: USAGE,
    content: [{ type: 'text', text }],
  };
}

function project(cases: readonly string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-budget-'));
  const files: Record<string, string> = {
    '.env': 'ANTHROPIC_API_KEY=sk-fake\n',
    'agents/main.md': '---\ndescription: 主 agent\n---\n你是执行者。\n',
  };
  for (const c of cases) {
    files[`evals/${c}.md`] = `---\nname: ${c}\nexpect_contains: ${c}\n---\n任务 ${c}\n`;
  }
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text, 'utf8');
  }
  return root;
}

describe('预算中断点', () => {
  it('shouldContinue 返回 false 之后不再启动新用例，跳过的条数进 skipped', async () => {
    const root = project(['a', 'b', 'c']);
    const config = loadConfig(root);
    const assets = discoverAssets({
      skills: config.skillsDir,
      agents: config.agentsDir,
      tools: config.toolsDir,
    });
    const client = scriptedClient([endTurn('a'), endTurn('b'), endTurn('c')]);
    // 前两条放行、第三条开始前闸关上（真实场景：跑完第 2 条之后 charge 发现超了）
    let asked = 0;
    const shouldContinue = () => {
      asked++;
      return asked <= 2;
    };
    const report = await runSuite({ config, assets, client, shouldContinue });
    assert.equal(asked, 3, '每条用例启动前问一次（含被拒的那条）');
    assert.equal(report.total, 2);
    assert.equal(report.cases.length, 2);
    assert.equal(report.skipped, 1);
    assert.deepEqual(
      report.cases.map((c) => c.name),
      ['a', 'b'],
      '顺序要稳住：报告会被逐字节比对',
    );
  });

  it('全部跑完时不写 skipped（跑完了与「跑了 0 条」在 JSON 里必须分得开）', async () => {
    const root = project(['a']);
    const config = loadConfig(root);
    const assets = discoverAssets({
      skills: config.skillsDir,
      agents: config.agentsDir,
      tools: config.toolsDir,
    });
    const report = await runSuite({
      config,
      assets,
      client: scriptedClient([endTurn('a')]),
      shouldContinue: () => true,
    });
    assert.equal('skipped' in report, false);
    assert.equal(report.total, 1);
  });

  it('不传 shouldContinue 时行为与引入这个选项之前完全一致', async () => {
    const root = project(['a', 'b']);
    const config = loadConfig(root);
    const assets = discoverAssets({
      skills: config.skillsDir,
      agents: config.agentsDir,
      tools: config.toolsDir,
    });
    const report = await runSuite({
      config,
      assets,
      client: scriptedClient([endTurn('a'), endTurn('b')]),
    });
    assert.equal(report.total, 2);
    assert.equal('skipped' in report, false);
  });
});
