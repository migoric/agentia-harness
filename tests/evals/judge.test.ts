import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { type ModelClient, scriptedClient } from '@migor/agentia';
import { discoverAssets } from '../../src/assets/discover.ts';
import { loadConfig } from '../../src/config/index.ts';
import { loadEvalCases } from '../../src/evals/case/load.ts';
import { judgeOnce, readRubric } from '../../src/evals/judge/judge.ts';
import { pickTuning, runSuite } from '../../src/evals/run/run.ts';
import { caseSetFingerprint } from '../../src/evals/types.ts';

/**
 * 判官 —— 开放式质量的那一半。
 *
 * 这里钉的不是「模型判得准不准」（那要靠校准样本说话），而是**边界**：
 * 判官默认不许动通过率、要动必须先校准、它自己坏掉时算失败而不是算通过。
 * 把这三条搞错的后果是一样的：一份看起来很专业的报告，结论却是模型的一句话。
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
    type: 'message' as const,
    role: 'assistant' as const,
    model: 'claude-opus-5',
    stop_reason: 'end_turn' as const,
    stop_sequence: null,
    usage: USAGE,
    content: [{ type: 'text' as const, text }],
  };
}

/** 判官用的假客户端：按「这次问的是什么」决定回什么 JSON */
function judgeClient(answer: (prompt: string) => string): ModelClient {
  return {
    messages: {
      stream(params) {
        const prompt = JSON.stringify(params.messages);
        return {
          on() {
            // 测试里不消费增量
          },
          async finalMessage() {
            return endTurn(answer(prompt));
          },
        };
      },
    },
  };
}

function yesAll(checks: number): string {
  return JSON.stringify({
    answers: Array.from({ length: checks }, (_, i) => ({ i: i + 1, yes: true })),
  });
}

const RUBRIC = '# 退款话术\n- 是否说清了到账时间？\n- 有没有安抚客户？\n';

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-judge-'));
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text, 'utf8');
  }
  return root;
}

function gold(count: number, passes = true): string {
  return JSON.stringify(
    Array.from({ length: count }, (_, i) => ({
      rubric: 'rubrics/tone.md',
      task: '把订单退掉',
      output: `GOLD 样本 ${i}`,
      passes,
    })),
  );
}

describe('清单格式', () => {
  it('标题 + 条目', () => {
    const root = project({ 'rubrics/tone.md': RUBRIC });
    const r = readRubric(join(root, 'rubrics/tone.md'), 'x');
    assert.equal(r.title, '退款话术');
    assert.deepEqual(r.checks, ['是否说清了到账时间？', '有没有安抚客户？']);
  });

  it('既不是标题也不是列表项 ⇒ 报错（拼错的项目符号会让那条检查静默消失）', () => {
    const root = project({ 'rubrics/tone.md': '# 标题\n1. 编号不是列表项\n' });
    assert.throws(() => readRubric(join(root, 'rubrics/tone.md'), 'x'), /既不是标题也不是列表项/);
  });

  it('重复条目、空清单、超过 12 条都拒绝', () => {
    const dup = project({ 'r.md': '- a\n- a\n' });
    assert.throws(() => readRubric(join(dup, 'r.md'), 'x'), /重复/);
    const empty = project({ 'r.md': '# 只有标题\n' });
    assert.throws(() => readRubric(join(empty, 'r.md'), 'x'), /一条检查都没有/);
    const many = project({ 'r.md': Array.from({ length: 13 }, (_, i) => `- ${i}`).join('\n') });
    assert.throws(() => readRubric(join(many, 'r.md'), 'x'), /超过 12 条/);
  });
});

describe('判官读数', () => {
  const rubric = {
    title: 't',
    checks: ['a', 'b', 'c'],
    path: 'r.md',
  };

  it('逐条 yes/no ⇒ 算比例，指出哪条没过', async () => {
    const client = judgeClient(() =>
      JSON.stringify({
        answers: [
          { i: 1, yes: true },
          { i: 2, yes: false },
          { i: 3, yes: true },
        ],
      }),
    );
    const rec = await judgeOnce({
      client,
      model: 'j',
      rubric,
      min: 1,
      gate: true,
      task: '任务',
      text: '回答',
    });
    assert.equal(rec.yes, 2);
    assert.equal(rec.total, 3);
    assert.equal(rec.score, 0.6667);
    assert.equal(rec.failed, true);
    assert.deepEqual(rec.misses, ['b']);
    assert.equal(rec.gate, true);
  });

  it('条目数对不上 / yes 不是布尔 / 没有 JSON ⇒ 记成判官故障，不算它「合格」', async () => {
    for (const bad of [
      JSON.stringify({ answers: [{ i: 1, yes: true }] }),
      JSON.stringify({
        answers: [
          { i: 1, yes: 'yes' },
          { i: 2, yes: true },
          { i: 3, yes: true },
        ],
      }),
      '我觉得都挺好的',
    ]) {
      const rec = await judgeOnce({
        client: judgeClient(() => bad),
        model: 'j',
        rubric,
        min: 1,
        gate: true,
        task: 't',
        text: 'x',
      });
      assert.equal(rec.failed, false, '故障不该被读成「判官说不好」');
      assert.ok(rec.error !== undefined && rec.error.length > 0);
    }
  });
});

describe('门控：判官默认无权改通过率', () => {
  const files = (extra: Record<string, string>): Record<string, string> => ({
    '.env': 'ANTHROPIC_API_KEY=sk-fake\n',
    'agents/main.md': '---\ndescription: 主 agent\n---\n你是执行者。\n',
    'evals/rubrics/tone.md': RUBRIC,
    ...extra,
  });

  it('没开 --judge ⇒ 不打分、报告里没有 judge 字段（用例照规则式断言判）', async () => {
    const root = project(
      files({
        'evals/e.md':
          '---\nname: e\nexpect_contains: 已处理\njudge: rubrics/tone.md\n---\n退掉 42\n',
      }),
    );
    const config = loadConfig(root);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    const report = await runSuite({
      config,
      assets,
      client: scriptedClient([endTurn('已处理')]),
    });
    assert.equal(report.passed, 1);
    assert.equal(report.cases[0]?.judge, undefined);
  });

  it('开了 --judge 但没写 judge_gate ⇒ 只留读数，判坏也不改通过率', async () => {
    const root = project(
      files({
        'evals/e.md':
          '---\nname: e\nexpect_contains: 已处理\njudge: rubrics/tone.md\n---\n退掉 42\n',
      }),
    );
    const config = loadConfig(root);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    const report = await runSuite({
      config,
      assets,
      client: scriptedClient([endTurn('已处理')]),
      judge: {
        model: 'judge-1',
        client: judgeClient(() =>
          JSON.stringify({
            answers: [
              { i: 1, yes: false },
              { i: 2, yes: false },
            ],
          }),
        ),
      },
    });
    assert.equal(report.passed, 1, '读数是给人看的，不许动门');
    assert.equal(report.cases[0]?.judge?.yes, 0);
    assert.equal(report.cases[0]?.judge?.gate, false);
    assert.equal(report.judgeCalibration, undefined, '没开 judge_gate 就不需要校准');
  });

  it('写了 judge_gate 却没开 --judge ⇒ 跑之前就拒绝', async () => {
    const root = project(
      files({
        'evals/e.md':
          '---\nname: e\nexpect_contains: 已处理\njudge: rubrics/tone.md\njudge_gate: true\n---\n退掉 42\n',
      }),
    );
    const config = loadConfig(root);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    await assert.rejects(
      () => runSuite({ config, assets, client: scriptedClient([endTurn('已处理')]) }),
      /--judge/,
    );
  });

  it('要门控但没有校准样本 ⇒ 拒绝，并指出格式在哪看', async () => {
    const root = project(
      files({
        'evals/e.md':
          '---\nname: e\nexpect_contains: 已处理\njudge: rubrics/tone.md\njudge_gate: true\n---\n退掉 42\n',
      }),
    );
    const config = loadConfig(root);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    await assert.rejects(
      () =>
        runSuite({
          config,
          assets,
          client: scriptedClient([endTurn('已处理')]),
          judge: { model: 'j', client: judgeClient(() => yesAll(2)) },
        }),
      /judge-gold\.json/,
    );
  });

  it('校准样本不足 8 条 ⇒ 拒绝（一致率没有意义）', async () => {
    const root = project(
      files({
        'evals/e.md':
          '---\nname: e\nexpect_contains: 已处理\njudge: rubrics/tone.md\njudge_gate: true\n---\n退掉 42\n',
        'evals/judge-gold.json': gold(3),
      }),
    );
    const config = loadConfig(root);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    await assert.rejects(
      () =>
        runSuite({
          config,
          assets,
          client: scriptedClient([endTurn('已处理')]),
          judge: { model: 'j', client: judgeClient(() => yesAll(2)) },
        }),
      /少于 8 条/,
    );
  });

  it('校准一致率不够 ⇒ 拒绝，并说清它错在哪', async () => {
    const root = project(
      files({
        'evals/e.md':
          '---\nname: e\nexpect_contains: 已处理\njudge: rubrics/tone.md\njudge_gate: true\n---\n退掉 42\n',
        // 人工标的是「都不合格」，判官全说合格 ⇒ 0% 一致
        'evals/judge-gold.json': gold(10, false),
      }),
    );
    const config = loadConfig(root);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    await assert.rejects(
      () =>
        runSuite({
          config,
          assets,
          client: scriptedClient([endTurn('已处理')]),
          judge: { model: 'j', client: judgeClient(() => yesAll(2)) },
        }),
      /一致率/,
    );
  });

  it('校准通过 + 判坏 ⇒ 这条失败，报告留下校准事实', async () => {
    const root = project(
      files({
        'evals/e.md':
          '---\nname: e\nexpect_contains: 已处理\njudge: rubrics/tone.md\njudge_gate: true\n---\n退掉 42\n',
        'evals/judge-gold.json': gold(10, true),
      }),
    );
    const config = loadConfig(root);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    const report = await runSuite({
      config,
      assets,
      client: scriptedClient([endTurn('已处理')]),
      judge: {
        model: 'judge-1',
        client: judgeClient((prompt) =>
          prompt.includes('GOLD')
            ? yesAll(2)
            : JSON.stringify({
                answers: [
                  { i: 1, yes: true },
                  { i: 2, yes: false },
                ],
              }),
        ),
      },
    });
    assert.equal(report.passed, 0);
    assert.match(String(report.cases[0]?.failures.join(' ')), /判官判定不合格：1\/2/);
    // 校准事实必须随报告落盘：否则读者无法判断「这是判官看错」还是「agent 真退步」
    assert.deepEqual(report.judgeCalibration, {
      model: 'judge-1',
      entries: 10,
      agreement: 1,
      rubrics: ['rubrics/tone.md'],
    });
  });

  it('校准通过 + 判好 ⇒ 通过，且读数留在报告里', async () => {
    const root = project(
      files({
        'evals/e.md':
          '---\nname: e\nexpect_contains: 已处理\njudge: rubrics/tone.md\njudge_gate: true\n---\n退掉 42\n',
        'evals/judge-gold.json': gold(10, true),
      }),
    );
    const config = loadConfig(root);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    const report = await runSuite({
      config,
      assets,
      client: scriptedClient([endTurn('已处理')]),
      judge: { model: 'judge-1', client: judgeClient(() => yesAll(2)) },
    });
    assert.equal(report.passed, 1, JSON.stringify(report.cases[0]?.failures));
    assert.equal(report.cases[0]?.judge?.score, 1);
  });

  it('判官自己坏掉 ⇒ 门控用例判失败（「没跑成」不是「合格」）', async () => {
    const root = project(
      files({
        'evals/e.md':
          '---\nname: e\nexpect_contains: 已处理\njudge: rubrics/tone.md\njudge_gate: true\n---\n退掉 42\n',
        'evals/judge-gold.json': gold(10, true),
      }),
    );
    const config = loadConfig(root);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    const report = await runSuite({
      config,
      assets,
      client: scriptedClient([endTurn('已处理')]),
      judge: {
        model: 'judge-1',
        client: judgeClient((prompt) => (prompt.includes('GOLD') ? yesAll(2) : '这不是 JSON')),
      },
    });
    assert.equal(report.passed, 0);
    assert.match(String(report.cases[0]?.failures.join(' ')), /判官没有给出结论/);
  });

  it('改一条问句 ⇒ 用例集指纹变（判定标准变了）', () => {
    const a = project(
      files({
        'evals/e.md': '---\nname: e\nexpect_contains: x\njudge: rubrics/tone.md\n---\n任务\n',
      }),
    );
    const b = project(
      files({
        'evals/e.md': '---\nname: e\nexpect_contains: x\njudge: rubrics/tone.md\n---\n任务\n',
      }),
    );
    writeFileSync(
      join(b, 'evals/rubrics/tone.md'),
      '# 退款话术\n- 是否说清了到账时间？\n- 有没有安抚客户情绪？\n',
    );
    assert.notEqual(
      caseSetFingerprint(loadEvalCases(join(a, 'evals'))),
      caseSetFingerprint(loadEvalCases(join(b, 'evals'))),
    );
  });
});

describe('判官随调优一起往下传', () => {
  it('pickTuning 带走 judge —— 基线与候选必须同一个判官', () => {
    const t = pickTuning({ judge: { model: 'judge-x' }, timeoutMs: 1000 });
    assert.deepEqual(t.judge, { model: 'judge-x' });
    // 没给就不出现：显式 undefined 与「不传」是两件事，缺省值不同会让报告不可比
    assert.equal('judge' in pickTuning({}), false);
  });
});
