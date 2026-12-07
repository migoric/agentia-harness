/**
 * 判据强度盘点 —— 只读、零成本，但它回答的问题很硬：**这份用例集能不能撑起采纳判据**。
 *
 * 五条断言分别钉一个分级、两个边界（判官不算强级、`max_tokens` 不算对错），
 * 以及结论那句门槛（< 60% 要明说，全软要退出码 1）。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { auditCases } from '../../src/rsi/case/audit.js';

/** 键是 `evals/` 下的相对路径；`.md` 用例自动包 frontmatter，其余原样写 */
function project(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-audit-'));
  for (const [name, body] of Object.entries(files)) {
    const p = join(root, 'evals', name);
    mkdirSync(join(p, '..'), { recursive: true });
    const isCase = !name.includes('/');
    writeFileSync(p, isCase ? `---\n${body}\n---\n\n做点事\n` : body, 'utf8');
  }
  return join(root, 'evals');
}

/** 一条最小可用的评分清单（`readRubric` 只认标题与 `- 问句`） */
const RUBRIC = '# 退款口径\n- 说明里给出了退款金额\n';

const one = (fm: string): ReturnType<typeof auditCases> => auditCases(project({ 'a.md': fm }));

describe('判据分级：取用例里最硬的那一条断言', () => {
  it('expect_effects ⇒ 环境观测（它证明世界变了，别的只证明过程）', () => {
    const r = one('name: a\nexpect_effects: [orders.1.status=refunded]\nexpect_contains: 已退款');
    assert.equal(r.cases[0]?.strength, '环境观测');
    assert.deepEqual(r.cases[0]?.basis, ['expect_effects']);
    assert.equal(r.hardRate, 1);
  });

  it('工具 / 次数 / 入参 / 技能 / 收尾原因 ⇒ 可执行观测', () => {
    for (const fm of [
      'name: a\nexpect_tools: [refund]',
      'name: a\nexpect_tool_counts: "refund:1"',
      'name: a\nexpect_tool_args: [{tool: refund, substring: "42"}]',
      'name: a\nexpect_skills: [refund_policy]',
      'name: a\nexpect_stop: [suspended]',
    ]) {
      assert.equal(one(fm).cases[0]?.strength, '可执行观测', fm);
    }
  });

  it('只有文本匹配 ⇒ 软判据，且 `not_matches` 与 `contains` 同级', () => {
    for (const fm of [
      'name: a\nexpect_contains: 三条',
      'name: a\nexpect_not_matches: "\\\\d+ 元"',
    ]) {
      const r = one(fm);
      assert.equal(r.cases[0]?.strength, '软判据', fm);
      assert.equal(r.hard, 0);
    }
  });

  it('什么都不写 ⇒ 只判没崩（`ok` 缺省 true），并说清它等于没验', () => {
    // 加载期会拒「一个断言都没有」的用例，所以「只判没崩」的真实形状是只写了 ok
    const r = one('name: a\nexpect_ok: true');
    assert.equal(r.cases[0]?.strength, '只判没崩');
    assert.match(r.cases[0]?.note ?? '', /答什么都算过/);
  });

  it('`max_tokens` 不是对错判据：它挡的是「太贵」，仍算只判没崩', () => {
    const r = one('name: a\nexpect_max_tokens: 800');
    assert.equal(r.cases[0]?.strength, '只判没崩');
    assert.match(r.cases[0]?.note ?? '', /别太贵/);
    assert.match(r.verdict, /只判没崩/);
  });
});

describe('判官：是补充，不是替代', () => {
  it('只判没崩却配了判官 ⇒ 附注点明「判官读数不进 passed」', () => {
    // 只写 judge 不写 judge_gate 的用例在加载期就被拒了（「没有任何断言」）——
    // 所以能走到这里的形状是「只写了 ok + 一个不进判定的判官」
    const r = auditCases(
      project({ 'a.md': 'name: a\nexpect_ok: true\njudge: rubrics/x.md', 'rubrics/x.md': RUBRIC }),
    );
    assert.equal(r.cases[0]?.strength, '只判没崩');
    assert.match(r.cases[0]?.note ?? '', /不进 passed/);
  });

  it('开了 judge_gate 也仍不升到硬级（它还是模型给模型打分）', () => {
    const r = auditCases(
      project({
        'a.md': 'name: a\njudge: rubrics/x.md\njudge_gate: true\nexpect_effects: [x.y=1]',
        'rubrics/x.md': RUBRIC,
      }),
    );
    assert.equal(r.cases[0]?.strength, '环境观测');
    // 硬级由 effects 撑着；判官那条仍要留一句
    assert.match(r.cases[0]?.note ?? '', /仍不是「世界对了没有」的证据/);
  });
});

describe('结论：低于门槛要明说，全软要能被脚本抓住', () => {
  it('硬判据 < 60% ⇒ 结论里写清比例与后果', () => {
    const r = auditCases(
      project({
        'a.md': 'name: a\nexpect_effects: [x.y=1]',
        'b.md': 'name: b\nexpect_contains: 结论',
        'c.md': 'name: c\nexpect_matches: "\\\\d"',
        'd.md': 'name: d\nexpect_ok: true',
      }),
    );
    assert.equal(r.hard, 1);
    assert.equal(r.total, 4);
    assert.equal(r.hardRate, 0.25);
    assert.match(r.verdict, /低于 60%/);
    assert.match(r.verdict, /假绿/);
  });

  it('一条硬判据都没有 ⇒ 结论说「通过率不能当判据用」', () => {
    const r = auditCases(project({ 'a.md': 'name: a\nexpect_contains: 结论' }));
    assert.equal(r.hard, 0);
    assert.match(r.verdict, /不能当判据用/);
  });

  it('一条用例都没有 ⇒ 说清下一步是「先写一条能判对错的」', () => {
    const r = auditCases(mkdtempSync(join(tmpdir(), 'harness-audit-empty-')));
    assert.equal(r.total, 0);
    assert.equal(r.hardRate, 0);
    assert.match(r.verdict, /先写一条能判对错的/);
  });

  it('留出集与 train 分开记（盘点是全库的，但读者要知道它是哪一半）', () => {
    const r = auditCases(
      project({
        'a.md': 'name: a\nexpect_effects: [x.y=1]',
        // 全标 holdout 的工程在加载期就被拒：至少要留一条 train 供归因与提案
        'b.md': 'name: b\nsplit: holdout\nphase: 1\nexpect_effects: [x.y=1]',
      }),
    );
    assert.deepEqual(
      r.cases.map((c) => c.split),
      ['train', 'holdout'],
    );
  });
});
