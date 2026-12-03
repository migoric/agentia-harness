/**
 * 候选验证的「判定已定」早停。
 *
 * 这条规则省的不是噪声，是**明确答案之后的钱**：一条注定被拒的提案，此前要跑满
 * 整个 train 集才知道结论。判据必须窄 —— 只有「剩下的用例在基线里本来就全过」
 * 才停，因为那种用例无论候选怎么做都只能持平（它们不可能贡献 `fixedCases`）。
 *
 * 三件事分开测：早停真的发生（而且原因标成 `decided` 不是 `budget`）、有潜在收益时
 * 不停、不同调用方（`earlyStop` 缺省关）拿到的仍是完整读数。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { Trace } from '@migor/agentia';
import { discoverAssets } from '../../src/assets/discover.js';
import { loadConfig } from '../../src/config/index.js';
import { runSuite } from '../../src/evals/run/run.js';
import type { Proposal } from '../../src/rsi/types.js';
import { verifyProposal } from '../../src/rsi/verify/verify.js';
import type { CaseRunner } from '../../src/run/case-runner.js';
import type { RunOutcome } from '../../src/run/runner.js';

const BODY = '你是答录器。照任务要求作答。';

const TRACE = {
  traceId: 't-early',
  rootSpanId: 's-early',
  status: 'ok',
  startedAt: 0,
  endedAt: 1,
  spans: [],
  totalUsage: { inputTokens: 3, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0 },
} as unknown as Trace;

/** 四条用例：`b`（以及可选的 `d`）在基线里就是红的，其余全绿 */
function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'early-stop-'));
  mkdirSync(join(dir, 'agents'), { recursive: true });
  mkdirSync(join(dir, 'evals'), { recursive: true });
  writeFileSync(
    join(dir, 'agents', 'main.md'),
    `---\nname: main\ndescription: 答录器\n---\n${BODY}\n`,
  );
  for (const [name, want] of [
    ['a', '甲答案'],
    ['b', '乙答案'],
    ['c', '丙答案'],
    ['d', '丁答案'],
  ] as const) {
    writeFileSync(
      join(dir, 'evals', `${name}.md`),
      `---\nname: ${name}\nexpect_ok: true\nexpect_contains: ${want}\nexpect_max_tokens: 20000\n---\n\n任务${name.toUpperCase()}：请作答。\n`,
    );
  }
  return dir;
}

/**
 * 假 runner：按用例正文里的「任务X」返回对应文本。
 *
 * `broken` 里的用例**永远**返回错的正文 —— 于是它们在基线里是红的、在候选里也还是红的，
 * 正好构成「这一轮不可能修好」的形状。
 */
function runnerOf(broken: readonly string[]): CaseRunner {
  return {
    model: 'stub',
    agent: { name: 'stub', version: '1' },
    async run(task: string): Promise<RunOutcome> {
      const key = /任务([A-D])/.exec(task)?.[1] ?? 'A';
      const answer = { A: '甲答案', B: '乙答案', C: '丙答案', D: '丁答案' }[key] ?? '?';
      return {
        text: broken.includes(key) ? '（答偏了）' : answer,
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
}

function proposalOf(after: string): Proposal {
  return {
    id: 'p-early',
    modeId: 'm',
    kind: 'wrong_answer',
    rationale: 'r',
    patch: { target: 'agent:main', before: BODY, after },
    layer: 'L1',
  };
}

describe('候选验证的早停', () => {
  it('剩下的用例在基线里本来就全过 ⇒ 只跑失败的那条就收工，原因标 decided', async () => {
    const dir = project();
    const config = loadConfig(dir);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    // 基线：b 红，a/c/d 绿
    const runner = runnerOf(['B']);
    const baseline = await runSuite({ config, assets, runner });

    const outcome = await verifyProposal({
      config,
      assets,
      baseline,
      proposal: proposalOf('你是答录器。照任务要求作答，不要反问。'),
      runner,
      earlyStop: true,
    });

    // `order` 把基线里失败的 b 排到第一；它跑完仍然红，而剩下的 a/c/d 基线全绿 ⇒
    // 这一轮已经不可能有任何用例由挂变过
    assert.equal(outcome.candidate.total, 1, '只该跑 b 这一条');
    assert.equal(outcome.candidate.skipped, 3);
    assert.equal(
      outcome.candidate.skipReason,
      'decided',
      '标成 budget 的话，人照着提示去加预算重跑，只会得到同一个结论',
    );
    // 门必须判「可比」而不是「用例集变了」—— 早停的那一侧天然少几条
    assert.notEqual(outcome.gate.code, 'case_set_changed');
  });

  it('还有失败用例没修 ⇒ 不早停（那才是可能出收益的那部分）', async () => {
    const dir = project();
    const config = loadConfig(dir);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    // 基线：b、d 都红；候选里 d 会变绿（runner 只坏 B）
    const baseline = await runSuite({ config, assets, runner: runnerOf(['B', 'D']) });

    const outcome = await verifyProposal({
      config,
      assets,
      baseline,
      proposal: proposalOf('你是答录器。照任务要求作答，不要反问。'),
      runner: runnerOf(['B']),
      earlyStop: true,
    });

    assert.equal(outcome.candidate.skipped, undefined, '一条都不该省');
    assert.equal(outcome.candidate.total, 4);
    assert.deepEqual(outcome.gate.fixedCases, ['d'], 'd 应当被判成修好了');
  });

  it('不传 earlyStop ⇒ 跑满（regress / 手工采纳要的是完整读数）', async () => {
    const dir = project();
    const config = loadConfig(dir);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    const runner = runnerOf(['B']);
    const baseline = await runSuite({ config, assets, runner });

    const outcome = await verifyProposal({
      config,
      assets,
      baseline,
      proposal: proposalOf('你是答录器。照任务要求作答，不要反问。'),
      runner,
    });

    assert.equal(outcome.candidate.skipped, undefined);
    assert.equal(outcome.candidate.total, 4);
  });
});
