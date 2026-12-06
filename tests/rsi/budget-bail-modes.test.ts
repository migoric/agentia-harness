/**
 * 预算闸早退时，轮次记录必须说真话。
 *
 * 真机 2026-12-06 04:12Z 的读数：基线跑了 5 条用例、其中 2 条挂，token 235,396 超过
 * 20 万上限 ⇒ 预算闸在归因前关闸。于是 cycle JSON 写 `modes: []`、回执打「没有失败样本，
 * 无需改进」，而同一次运行的收尾行写「提前结束：预算用完」—— 两句话相反。
 *
 * 更实际的代价在 `mode-history.ts`：它把 `modes: []` 读成「那一轮绿过」并据此**截断**
 * 连续失败计数。于是一次有 2 条失败的轮次在历史上变成一次干净轮，同一个失败模式
 * 「已经连续两轮」这件事被抹掉。
 *
 * 断言落在两处：`modes` 有内容（记录可信），以及提案器没被调用（闸确实关着 ——
 * 修法只把闸挪到归因之后，不许让它变成白花钱）。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { Trace } from '@migor/agentia';
import { discoverAssets } from '../../src/assets/discover.js';
import { loadConfig } from '../../src/config/index.js';
import { runCycle } from '../../src/rsi/loop.js';
import type { Proposer } from '../../src/rsi/propose/propose.js';
import type { CaseRunner } from '../../src/run/case-runner.js';
import type { RunOutcome } from '../../src/run/runner.js';

const TRACE = {
  traceId: 't-budget',
  rootSpanId: 's-budget',
  status: 'ok',
  startedAt: 0,
  endedAt: 1,
  spans: [],
  totalUsage: { inputTokens: 3, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0 },
} as unknown as Trace;

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'budget-bail-modes-'));
  mkdirSync(join(dir, 'agents'), { recursive: true });
  mkdirSync(join(dir, 'evals'), { recursive: true });
  writeFileSync(
    join(dir, 'agents', 'main.md'),
    '---\nname: main\ndescription: 答录器\n---\n你是答录器。\n',
  );
  // 一条会过、一条会挂：挂的那条必须出现在 modes 里，否则记录又在说谎
  writeFileSync(
    join(dir, 'evals', 'a-pass.md'),
    '---\nname: a-pass\nexpect_contains: 甲\nexpect_max_tokens: 20000\n---\n\n任务甲：请作答。\n',
  );
  writeFileSync(
    join(dir, 'evals', 'b-fail.md'),
    '---\nname: b-fail\nexpect_contains: 乙\nexpect_max_tokens: 20000\n---\n\n任务乙：请作答。\n',
  );
  return dir;
}

describe('预算在归因前关闸', () => {
  it('记录里要有失败模式，而不是 modes: []', async () => {
    const dir = project();
    const config = loadConfig(dir);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });

    const runner: CaseRunner = {
      model: 'stub',
      agent: { name: 'stub', version: '1' },
      async run(): Promise<RunOutcome> {
        return {
          text: '甲',
          ok: true,
          stopReason: 'end_turn',
          iterations: 1,
          trace: TRACE,
          tokens: 5,
          costUsd: undefined,
          costNote: 'unreported',
          durationMs: 1,
          skills: [],
          subagents: [],
        } as unknown as RunOutcome;
      },
    } as unknown as CaseRunner;

    let proposed = 0;
    const proposer: Proposer = {
      propose: async () => {
        proposed += 1;
        return { proposals: [], cost: { usd: 0, known: true } };
      },
    };

    // 基线自己就会花掉 > 1 token：闸在基线之后必然已经关着
    const report = await runCycle({ config, assets, runner, proposer, maxTokens: 1 });

    assert.equal(proposed, 0, '预算超了就不许再花钱提案');
    assert.equal(report.budget?.stopped, true, '这一轮必须标成预算停手');
    assert.equal(report.proposals.length, 0);
    assert.equal(report.modes.length, 1, '挂了一条，记录里就得有这一条');
    assert.deepEqual(report.modes[0]?.cases, ['b-fail']);
  });
});
