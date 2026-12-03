import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scriptedClient } from '@migor/agentia';
import { discoverAssets } from '../../src/assets/discover.ts';
import { loadConfig } from '../../src/config/index.ts';
import type { EvalReport } from '../../src/evals/types.ts';
import { duplicateOf, patchKey, priorAttempts } from '../../src/rsi/cycle/prior-attempts.ts';
import { splitKnown } from '../../src/rsi/cycle/verify-candidates.ts';
import { runCycle } from '../../src/rsi/loop.ts';
import { LlmProposer } from '../../src/rsi/propose/propose.ts';
import type { Proposal } from '../../src/rsi/types.ts';

/**
 * 「同一份资产上逐字相同的补丁不再验第二遍」。
 *
 * 这条规则的全部价值在**不花钱**：一轮只验一个提案，把那个额度花在已知答案上，
 * 这一轮就什么都没试。而它的全部风险也在省钱：判错了会永久跳过一个正当的重试。
 * 所以下面每条断言都对着一个「什么才叫同一份」的边界。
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

function patch(over: Partial<Proposal['patch']> = {}): Proposal['patch'] {
  return {
    target: 'agent:main',
    before: '你是执行者。',
    after: '你是执行者。结论：开头。',
    ...over,
  };
}

function proposal(over: Partial<Proposal['patch']> = {}, id = 'p1'): Proposal {
  return { id, modeId: 'm', kind: 'wrong_answer', layer: 'L1', rationale: '', patch: patch(over) };
}

function root(): string {
  return mkdtempSync(join(tmpdir(), 'harness-prior-'));
}

/**
 * 「当前这一轮」的报告 —— `duplicateOf` 拿它当环境基准。
 *
 * 三项都写满（模型 / 采样数 / 用例名）：任一缺席就会走「不知道 ⇒ 不搬结论」那条
 * 保守分支，而大多数用例要测的恰恰是**知道且相同**时的命中。
 */
function baseReport(over: Record<string, unknown> = {}): EvalReport {
  return {
    assetFingerprint: 'FP',
    model: 'claude-opus-5',
    // 样本数从 cases 上算（`envOfReport` 用 Σ `samples ?? 1`），不写顶层 ——
    // 顶层字段在 `--repeat 1` 时缺席，用它当环境签名会让判重整体失效
    cases: [
      { name: 'a', passed: true, samples: 3 },
      { name: 'b', passed: false, samples: 3 },
    ],
    ...over,
  } as never;
}

/** 手写一条轮次记录：读侧只校验结构，这里正好用它来构造「历史里的那一次」 */
function cycle(dir: string, id: string, verified: readonly Record<string, unknown>[]): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${id}.json`),
    `${JSON.stringify({ cycleId: id, at: '2026-12-01T00:00:00.000Z', dryRun: false, verified, accepted: [] })}\n`,
    'utf8',
  );
}

function outcome(
  p: Proposal['patch'],
  gate: Record<string, unknown>,
  extra: Record<string, unknown> = {},
  base: EvalReport = baseReport(),
): Record<string, unknown> {
  return {
    proposal: {
      id: p.target,
      modeId: 'm',
      kind: 'wrong_answer',
      layer: 'L1',
      rationale: '',
      patch: p,
    },
    baseline: base,
    candidate: { assetFingerprint: 'FP2', cases: [] },
    gate,
    ...extra,
  };
}

describe('priorAttempts —— 哪些「验过」的结论可以搬用', () => {
  it('同指纹 + 逐字相同 ⇒ 命中，带轮次与那次的理由', () => {
    const config = loadConfig(root());
    cycle(join(config.workspaceDir, 'rsi', 'cycles'), 'c1', [
      outcome(patch(), { ok: false, code: 'pass_rate_dropped', reason: '通过率下降 33.3pt' }),
    ]);
    const prior = priorAttempts(config, 'FP');
    const hit = duplicateOf(prior, proposal(), baseReport());
    assert.ok(hit !== undefined);
    assert.equal(hit.cycleId, 'c1');
    assert.match(hit.reason, /通过率下降/);
  });

  it('资产指纹不同 ⇒ 不算（资产变过，同一段正文的含义就变了）', () => {
    const config = loadConfig(root());
    cycle(join(config.workspaceDir, 'rsi', 'cycles'), 'c1', [
      outcome(patch(), { ok: false, code: 'pass_rate_dropped', reason: '通过率下降' }),
    ]);
    // 现在的资产已经不是那一轮的那一份
    assert.equal(duplicateOf(priorAttempts(config, 'OTHER'), proposal(), baseReport()), undefined);
  });

  it('被预算截断的那次不算结论（`incomplete` = 没验完）', () => {
    const config = loadConfig(root());
    cycle(join(config.workspaceDir, 'rsi', 'cycles'), 'c1', [
      outcome(patch(), { ok: false, code: 'incomplete', reason: '少跑 2 条（预算耗尽）' }),
    ]);
    assert.equal(duplicateOf(priorAttempts(config, 'FP'), proposal(), baseReport()), undefined);
  });

  it('留出集的否决带上留出集的理由 —— 那是「换一个方向」最该读的一句', () => {
    const config = loadConfig(root());
    cycle(join(config.workspaceDir, 'rsi', 'cycles'), 'c1', [
      outcome(
        patch(),
        { ok: true, code: 'pass', reason: '修好 1 条' },
        {
          holdout: { gate: { ok: false, code: 'case_regression', reason: 'hold01 从通过变失败' } },
        },
      ),
    ]);
    const hit = duplicateOf(priorAttempts(config, 'FP'), proposal(), baseReport());
    assert.ok(hit !== undefined);
    assert.match(hit.reason, /留出集未通过.*hold01/);
  });

  /**
   * `holdoutSkipped` 那条边界 —— 它守的是「没验过」与「验过、答案是否」的区别。
   *
   * 真机上这个形状很常见：两批留出集都用完之后，每轮都是「候选选出来了、没地方验」。
   * 若把它当已知答案，那条提案从此每次出现都被跳过 —— 而它其实一次都没跑过，
   * 直到有人补了新一批留出集也不会重验。
   */
  it('留出集没验成 ⇒ 不算已知答案（它没有答案，而不是答案是否）', () => {
    const config = loadConfig(root());
    cycle(join(config.workspaceDir, 'rsi', 'cycles'), 'c1', [
      outcome(
        patch(),
        { ok: true, code: 'pass', reason: '修好 1 条 wh01' },
        { holdoutSkipped: '留出集不可用：2 批全部用过' },
      ),
    ]);
    assert.equal(duplicateOf(priorAttempts(config, 'FP'), proposal(), baseReport()), undefined);
  });

  it('对照：没配留出集的工程，门过了却没采纳 ⇒ 仍是已知答案', () => {
    const config = loadConfig(root());
    cycle(join(config.workspaceDir, 'rsi', 'cycles'), 'c1', [
      outcome(patch(), { ok: true, code: 'pass', reason: '修好 1 条 wh01' }),
    ]);
    const hit = duplicateOf(priorAttempts(config, 'FP'), proposal(), baseReport());
    assert.ok(hit !== undefined, '没有 holdoutSkipped 的「过了门」是门给出的结论，应当可搬');
    assert.match(hit.reason, /过了门但当时没有被采纳/);
  });

  it('改了一个字就不算同一份 —— 相似不是已知答案', () => {
    const config = loadConfig(root());
    cycle(join(config.workspaceDir, 'rsi', 'cycles'), 'c1', [
      outcome(patch({ after: '你是执行者。先给结论。' }), {
        ok: false,
        code: 'pass_rate_dropped',
        reason: 'x',
      }),
    ]);
    const prior = priorAttempts(config, 'FP');
    assert.equal(duplicateOf(prior, proposal(), baseReport()), undefined, '正文不同 ⇒ 结论不可搬');
    assert.ok(
      duplicateOf(prior, proposal({ after: '你是执行者。先给结论。' }), baseReport()) !== undefined,
    );
  });

  it('只改 frontmatter 的提案按 settings 区分（正文一样但拧的旋钮不同）', () => {
    const config = loadConfig(root());
    cycle(join(config.workspaceDir, 'rsi', 'cycles'), 'c1', [
      outcome(patch({ settings: { model: 'a' } }), {
        ok: false,
        code: 'pass_rate_dropped',
        reason: 'x',
      }),
    ]);
    const prior = priorAttempts(config, 'FP');
    assert.equal(
      duplicateOf(prior, proposal({ settings: { model: 'b' } }), baseReport()),
      undefined,
    );
    assert.ok(
      duplicateOf(prior, proposal({ settings: { model: 'a' } }), baseReport()) !== undefined,
    );
  });

  it('patchKey 与 settings 的书写顺序无关（按 key 排序）', () => {
    assert.equal(
      patchKey(patch({ settings: { model: 'a', tools: 'x' } })),
      patchKey(patch({ settings: { tools: 'x', model: 'a' } })),
    );
  });

  /**
   * 环境三元组的三条边界。它们都来自同一个判据：**同一份补丁 ≠ 同一个实验**。
   * 判错的代价不是多花一次钱，是这一轮唯一的验证额度被浪费、而候选里的新提案
   * 连机会都没有 —— 症状会伪装成「提案器江郎才尽」。
   */
  it('换了模型 ⇒ 不算同一份答案（被观察的对象变了）', () => {
    const config = loadConfig(root());
    cycle(join(config.workspaceDir, 'rsi', 'cycles'), 'c1', [
      outcome(patch(), { ok: false, code: 'pass_rate_dropped', reason: 'x' }),
    ]);
    const prior = priorAttempts(config, 'FP');
    assert.ok(duplicateOf(prior, proposal(), baseReport()) !== undefined, '前置条件：同环境要命中');
    assert.equal(
      duplicateOf(prior, proposal(), baseReport({ model: 'claude-sonnet-5' })),
      undefined,
      '换模型是换了一个被观察对象，上一份结论不能搬',
    );
  });

  it('加了用例 ⇒ 不算 —— 那正是「约需 Y 条用例」建议的下一步', () => {
    const config = loadConfig(root());
    cycle(join(config.workspaceDir, 'rsi', 'cycles'), 'c1', [
      outcome(patch(), { ok: false, code: 'pass_rate_dropped', reason: 'x' }),
    ]);
    const prior = priorAttempts(config, 'FP');
    // 3 条 × 2 次与 2 条 × 3 次的总样本数相同 —— 隔离出「用例集形状变了」这一项
    const grown = baseReport({
      cases: [
        { name: 'a', passed: true, samples: 2 },
        { name: 'b', passed: false, samples: 2 },
        { name: 'c', passed: true, samples: 2 },
      ],
    });
    assert.equal(
      duplicateOf(prior, proposal(), grown),
      undefined,
      '照分辨率建议加了用例再试同一份补丁，不能被判重堵死',
    );
  });

  it('改了 --repeat ⇒ 不算（`underpowered` 那条分支的结论会变）', () => {
    const config = loadConfig(root());
    cycle(join(config.workspaceDir, 'rsi', 'cycles'), 'c1', [
      outcome(patch(), { ok: false, code: 'pass_rate_dropped', reason: 'x' }),
    ]);
    const deeper = baseReport({
      cases: [
        { name: 'a', passed: true, samples: 5 },
        { name: 'b', passed: false, samples: 5 },
      ],
    });
    assert.equal(duplicateOf(priorAttempts(config, 'FP'), proposal(), deeper), undefined);
  });

  it('老记录缺 model / samples ⇒ 不搬结论（不知道不等于相同）', () => {
    const config = loadConfig(root());
    cycle(join(config.workspaceDir, 'rsi', 'cycles'), 'c1', [
      outcome(
        patch(),
        { ok: false, code: 'pass_rate_dropped', reason: 'x' },
        {},
        // 用例集与样本数都与 baseReport 一致，只缺 model —— 隔离出「不可知」这一项
        {
          assetFingerprint: 'FP',
          cases: [
            { name: 'a', samples: 3 },
            { name: 'b', samples: 3 },
          ],
        } as never,
      ),
    ]);
    assert.equal(duplicateOf(priorAttempts(config, 'FP'), proposal(), baseReport()), undefined);
  });
});

describe('已知答案不占验证额度', () => {
  it('可验队列只留没验过的，且保持原顺序', () => {
    const config = loadConfig(root());
    cycle(join(config.workspaceDir, 'rsi', 'cycles'), 'c1', [
      outcome(patch(), { ok: false, code: 'pass_rate_dropped', reason: 'x' }),
    ]);
    const prior = priorAttempts(config, 'FP');
    const known = proposal();
    const fresh = proposal({ after: '你是执行者。先给结论再展开。' }, 'p2');
    const split = splitKnown([known, fresh], prior, baseReport());
    assert.deepEqual(
      split.fresh.map((p) => p.id),
      ['p2'],
      '已知答案若留在可验队列，`maxVerify: 1` 时会把它唯一的名额吃掉',
    );
    assert.deepEqual(
      split.known.map((k) => k.proposal.id),
      ['p1'],
    );
  });

  it('没有历史（prior 缺席）时全部可验 —— 加速手段拿不到就退化成旧行为', () => {
    const split = splitKnown([proposal()], undefined, baseReport());
    assert.equal(split.fresh.length, 1);
    assert.equal(split.known.length, 0);
  });
});

describe('一轮只验一个提案 —— 已知答案不该占用那个额度', () => {
  const AGENT_HEAD = '---\nname: main\nversion: 1\ndescription: 主 agent\n---\n';

  function project(): {
    config: ReturnType<typeof loadConfig>;
    assets: ReturnType<typeof discoverAssets>;
  } {
    const dir = root();
    const w = (rel: string, text: string): void => {
      const p = join(dir, rel);
      mkdirSync(join(p, '..'), { recursive: true });
      writeFileSync(p, text, 'utf8');
    };
    w('agents/main.md', `${AGENT_HEAD}你是执行者。\n`);
    w('evals/a.md', '---\nname: a\nexpect_contains: 结论\n---\n任务甲\n');
    const config = loadConfig(dir);
    return {
      config,
      assets: discoverAssets({ skills: config.skillsDir, agents: config.agentsDir }),
    };
  }

  /** 提案器恒定交出同一份「无效改动」：基线一直红，改动一直不解问题 ⇒ 两轮都不采纳 */
  const step = (params: unknown) => {
    const p = params as { system?: string | Array<{ text?: string }> };
    const system =
      typeof p.system === 'string'
        ? p.system
        : (p.system ?? []).map((b) => b.text ?? '').join('\n');
    if (system.includes('提示词工程师')) return endTurn('你是执行者。（无效改动）');
    return endTurn('不合格');
  };

  it('第二轮不会再验同一份补丁，而是直接判掉并说明理由', async () => {
    const { config, assets } = project();
    const first = await runCycle({
      config,
      assets,
      client: scriptedClient([step, step, step]),
      proposer: new LlmProposer(config),
    });
    assert.equal(first.verified.length, 1, '前置条件：第一轮真的验了（并且没过）');
    assert.equal(first.accepted.length, 0, '前置条件：资产没变 —— 第二轮才在同一份指纹上');

    const second = await runCycle({
      config,
      assets,
      // 只给基线 + 提案两次调用：候选若被派出去，这里的脚本就会用尽
      client: scriptedClient([step, step]),
      proposer: new LlmProposer(config),
    });
    assert.equal(second.verified.length, 0, '逐字相同的补丁不该再花一次验证');
    const dup = second.rejected.find((r) => r.reason.includes('逐字相同'));
    assert.ok(dup !== undefined, second.rejected.map((r) => r.reason).join(' | '));
    assert.match(dup.reason, /与 \d{4}-\d{2}-\d{2}T/);
  });
});
