/**
 * 工程故障：能修的进提案池，不能修的进记录 —— 两者不许混。
 *
 * 起因是一条真机读数（2026-12-03，`rsi-warehouse`）：一轮里「工具抛错」与「答错」
 * 同属 `repairRank 0`，于是 401 拿到了自己的改写提案，改的是一份完全无辜的技能正文；
 * 跑完一轮评测，还是 401。这一轮的产出本应是「去查端点」，实际产出是一份错补丁
 * 与一整轮的钱。
 *
 * 所以这里同时钉三件事：**归因**把它分出来、**提案**不许碰它、**记录**要留住它。
 * 第三条是关键 —— 让失败从记录里消失，等于让人再也无法知道它发生过。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { Trace } from '@migor/agentia';
import { discoverAssets } from '../../src/assets/discover.ts';
import { loadConfig } from '../../src/config/index.ts';
import { stopReasonOf } from '../../src/rsi/cycle/rounds.ts';
import { attribute, classify } from '../../src/rsi/detect/attribute.ts';
import { runCycle } from '../../src/rsi/loop.ts';
import type { Proposer } from '../../src/rsi/propose/propose.ts';
import { readCycles } from '../../src/rsi/record/cycles.ts';
import type { FailureSample } from '../../src/rsi/types.ts';
import type { CaseRunner } from '../../src/run/case-runner.ts';
import type { RunOutcome } from '../../src/run/runner.ts';

const TRACE = {
  traceId: 't1',
  rootSpanId: 's1',
  status: 'ok',
  startedAt: 0,
  endedAt: 1,
  spans: [],
  totalUsage: { inputTokens: 3, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0 },
} as unknown as Trace;

function sample(
  c: string,
  failures: readonly string[],
  stopReason = 'end_turn',
  skills: readonly string[] = ['s'],
): FailureSample {
  return {
    case: c,
    failures,
    stopReason,
    tokens: 10,
    iterations: 1,
    excerpt: '',
    skills,
    subagents: [],
  };
}

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'engineering-'));
  mkdirSync(join(dir, 'agents'), { recursive: true });
  mkdirSync(join(dir, 'skills', 's'), { recursive: true });
  mkdirSync(join(dir, 'evals'), { recursive: true });
  writeFileSync(
    join(dir, 'agents', 'main.md'),
    '---\nname: main\ndescription: 执行者\n---\n你是执行者。给出结论。\n',
  );
  writeFileSync(
    join(dir, 'skills', 's', 'SKILL.md'),
    '---\nname: s\ndescription: 口径查询\n---\n你查口径。\n',
  );
  writeFileSync(
    join(dir, 'evals', 'one.md'),
    '---\nname: one\nexpect_contains: 结论\n---\n给出结论。\n',
  );
  writeFileSync(
    join(dir, 'evals', 'two.md'),
    '---\nname: two\nexpect_contains: 结论\n---\n给出结论。\n',
  );
  return dir;
}

/** 只投递异常（模拟端点挂了 / 凭据过期）：每次 run 都抛 */
const throwingRunner = {
  model: 'stub',
  agent: { name: 'stub', version: '1' },
  async run(): Promise<RunOutcome> {
    throw new Error('401 Unauthorized');
  },
} as unknown as CaseRunner;

describe('归因：工程故障是一条独立的分支', () => {
  it('收尾原因是 error / threw / timeout ⇒ engineering，压过断言失败', () => {
    // 一次端点 401 的用例同样会「世界没变」。按后果归类会得到一条指向某个技能的
    // omission 提案 —— 而真正要修的是端点
    const s = sample('a', ['外部状态 "orders.O1.status" 是 unpaid，期望 refunded'], 'error');
    assert.equal(classify(s).kind, 'engineering');
  });

  it('不含这三个收尾原因的失败不受影响（aborted 是跑成的一次运行）', () => {
    const s = sample('a', ['正文缺少 "结论"'], 'aborted');
    assert.equal(classify(s).kind, 'stop_abnormal');
  });

  it('工程故障没有候选资产，且排在同一轮所有模式之后', () => {
    const eng = sample('a', ['run 抛出: 401 Unauthorized'], 'threw');
    const wrong = sample('b', ['正文缺少 "结论"']);
    const omission = sample('c', ['外部状态 "orders.O1.status" 是 unpaid，期望 refunded']);

    // 工程故障 5 条、可修的 1 条：按「失败最多的先处理」它会排第一，而它修不了
    const modes = attribute([
      eng,
      { ...eng, case: 'a2' },
      { ...eng, case: 'a3' },
      { ...eng, case: 'a4' },
      { ...eng, case: 'a5' },
      wrong,
      omission,
    ]);
    assert.equal(modes[modes.length - 1]?.kind, 'engineering');
    assert.deepEqual(modes.find((m) => m.kind === 'engineering')?.targets, []);
    assert.equal(modes[0]?.kind === 'engineering', false, '可修的模式必须排在前面');
  });

  it('签名只写收尾原因 —— 错误消息原文不能把同一个故障拆成多条模式', () => {
    const a = classify(sample('a', ['run 抛出: 401 Unauthorized'], 'threw'));
    const b = classify(sample('b', ['run 抛出: connect ECONNREFUSED'], 'threw'));
    assert.equal(a.signature, b.signature);
    assert.equal(a.signature, '工程故障:threw');
  });
});

describe('编排：只有工程故障时不提案、不验候选，但记录必须留住它', () => {
  it('跑一轮端点全挂的工程', async () => {
    const dir = project();
    const config = loadConfig(dir);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });

    let asked = 0;
    const proposer: Proposer = {
      propose: async () => {
        asked += 1;
        return { proposals: [], cost: { usd: 0, known: true } };
      },
    };

    const report = await runCycle({ config, assets, runner: throwingRunner, proposer });

    // 不提案：这一步真花钱，而它提出的每一条都会被同一个 401 打回
    assert.equal(asked, 0, '工程故障不该进提案器');
    assert.deepEqual(report.modes, []);
    assert.deepEqual(report.proposals, []);
    assert.deepEqual(report.verified, []);

    // 但也不能从记录里消失：两条用例、一条工程故障模式
    assert.equal(report.engineering?.length, 1);
    assert.equal(report.engineering?.[0]?.kind, 'engineering');
    assert.equal(report.engineering?.[0]?.count, 2);
    assert.deepEqual(report.engineering?.[0]?.cases, ['one', 'two']);

    // 停止理由是独立的一条：再跑一轮只会得到同一批 401
    assert.equal(stopReasonOf(report), 'engineering_only');

    // 落盘：`rsi ledger` 与看板读的是这一份
    const disk = readCycles(config).at(-1);
    assert.equal(disk?.engineering?.[0]?.kind, 'engineering');
  });

  it('没有失败样本时仍然是 no_failures，不冒充工程故障', async () => {
    const dir = project();
    const config = loadConfig(dir);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    const okRunner = {
      model: 'stub',
      agent: { name: 'stub', version: '1' },
      async run(): Promise<RunOutcome> {
        return {
          text: '结论：可以',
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

    const report = await runCycle({
      config,
      assets,
      runner: okRunner,
      proposer: { propose: async () => ({ proposals: [], cost: { usd: 0, known: true } }) },
    });
    assert.equal(report.engineering, undefined);
    assert.equal(stopReasonOf(report), 'no_failures');
  });
});
