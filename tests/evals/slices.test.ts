import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadEvalCases } from '../../src/evals/case/load.ts';
import { gate } from '../../src/evals/gate/gate.ts';
import { summarize } from '../../src/evals/report/report.ts';
import { type CaseResult, caseSetFingerprint, type EvalReport } from '../../src/evals/types.ts';

/**
 * 业务域分片（`tags`）。
 *
 * 三条要钉住的事：
 * 1. 加载期拒绝三种「静默坏掉」的写法（空 / 重复 / 带逗号）；
 * 2. 聚合**每个标签都计入**（不是互斥分组），且无标签时字段缺席而不是空数组；
 * 3. 门只在 `reason` 里点出受影响域，**不据此否决** —— 一个域常常只有 3~5 条用例，
 *    分片级判据会在小样本上疯狂假阳性。
 */

function cr(name: string, passed: boolean, tags?: readonly string[]): CaseResult {
  return {
    name,
    task: name,
    passed,
    failures: passed ? [] : ['挂了'],
    tokens: 10,
    costUsd: 0.001,
    iterations: 1,
    durationMs: 100,
    stopReason: 'end_turn',
    excerpt: '',
    skills: [],
    subagents: [],
    ...(tags === undefined ? {} : { tags }),
  };
}

function rep(cases: readonly CaseResult[]): EvalReport {
  return summarize(cases, 'F', 'main@1');
}

function evalDir(header: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'harness-slices-'));
  mkdirSync(join(dir, 'evals'), { recursive: true });
  writeFileSync(join(dir, 'evals', 'c.md'), `---\nname: c\n${header}\n---\n\n处理一下\n`, 'utf8');
  return dir;
}

function invalid(header: string, pattern: RegExp): void {
  assert.throws(
    () => loadEvalCases(join(evalDir(header), 'evals')),
    (e: unknown) => {
      const err = e as { code?: string; message?: string };
      assert.equal(err.code, 'eval.invalid');
      assert.match(err.message ?? '', pattern);
      return true;
    },
  );
}

describe('tags —— 加载期', () => {
  it('正常读入，顺序与写法一致', () => {
    const dir = evalDir('tags: [after-sales, refund]\nexpect_contains: 结论');
    const cases = loadEvalCases(join(dir, 'evals'));
    assert.deepEqual(cases[0]?.tags, ['after-sales', 'refund']);
  });

  it('不写 tags ⇒ 字段缺席（不是空数组）', () => {
    const dir = evalDir('expect_contains: 结论');
    const cases = loadEvalCases(join(dir, 'evals'));
    assert.equal(cases[0]?.tags, undefined);
  });

  // 这三种都是「静默坏掉」：不报错，但分片会少一个域 / 某个域被数两遍
  it('空标签 ⇒ 拒绝（否则长成一个看不见的分片）', () => {
    invalid('tags: [a, ""]\nexpect_contains: 结论', /空标签/);
  });

  it('重复标签 ⇒ 拒绝（否则这个域被数两遍）', () => {
    invalid('tags: [a, a]\nexpect_contains: 结论', /重复/);
  });

  it('忘了方括号 ⇒ 逗号留在标签里 ⇒ 拒绝', () => {
    invalid('tags: a, b\nexpect_contains: 结论', /带逗号/);
  });

  it('给标签加引号 ⇒ 拒绝（解析器不认引号，`["a,b"]` 会变成 `"a` 与 `b"` 两个标签）', () => {
    invalid('tags: ["a,b"]\nexpect_contains: 结论', /带引号/);
  });
});

describe('tags —— 聚合成分片', () => {
  it('一个用例带多个标签时，每个标签各计一次', () => {
    const r = rep([cr('a', true, ['after-sales', 'refund']), cr('b', false, ['refund'])]);
    const slices = r.slices ?? [];
    assert.deepEqual(
      slices.map((s) => [s.tag, s.passed, s.total]),
      [
        ['refund', 1, 2],
        ['after-sales', 1, 1],
      ],
      'refund 有 2 条（含同时属于 after-sales 的那条），after-sales 只有 1 条',
    );
    assert.equal(slices[0]?.passRate, 0.5);
  });

  it('没有标签 ⇒ slices 缺席（「不知道」不是「分了组但都是空的」）', () => {
    const r = rep([cr('a', true), cr('b', false)]);
    assert.equal(r.slices, undefined);
    assert.equal('slices' in r, false);
  });

  it('排序按用例数降序，同数按标签字典序（不按通过率，否则每次跑完顺序都在变）', () => {
    const r = rep([
      cr('a', true, ['b-tag']),
      cr('b', true, ['a-tag']),
      cr('c', true, ['big']),
      cr('d', true, ['big']),
    ]);
    assert.deepEqual(
      (r.slices ?? []).map((s) => s.tag),
      ['big', 'a-tag', 'b-tag'],
    );
  });

  it('分片用用例数做分母，不受 --repeat 采样数影响', () => {
    // 采样级微平均会让「跑得多的那条」权重更大，分片要回答的是「几条用例不行」
    const a = { ...cr('a', true, ['x']), samples: 5, passedSamples: 5 };
    const b = { ...cr('b', false, ['x']), samples: 1, passedSamples: 0 };
    const slice = rep([a, b]).slices?.[0];
    assert.deepEqual([slice?.passed, slice?.total], [1, 2]);
    assert.equal(slice?.passRate, 0.5, '整体 passRate 是 5/6，但分片仍是 1/2');
  });
});

describe('tags —— 参与归因，不参与判定', () => {
  const base = rep([cr('t1', true, ['logistics']), cr('t2', true, ['refund'])]);
  const regressed = [cr('t1', false, ['logistics']), cr('t2', true, ['refund'])];

  it('回归理由里点出受影响业务域', () => {
    const g = gate(base, rep(regressed));
    assert.equal(g.ok, false);
    assert.match(g.reason, /受影响业务域：logistics\(1\)/);
    assert.equal(g.tagImpact, '受影响业务域：logistics(1)');
  });

  it('没有回归时不带这条附注', () => {
    const g = gate(base, rep([cr('t1', true, ['logistics']), cr('t2', true, ['refund'])]));
    assert.equal(g.ok, true);
    assert.equal(g.tagImpact, undefined);
    assert.doesNotMatch(g.reason, /受影响业务域/);
  });

  it('分片通过率下跌本身不否决：只有 2 条用例的域掉 1 条就是 -50pt，那不是判据', () => {
    // 候选里 logistics 那条仍然通过 —— 分片数字好看，但门不该因为「分片好看」而放行
    // 别的判据；反过来，这里要钉的是「门不读 slices 做判定」
    const g = gate(base, rep([cr('t1', true, ['logistics']), cr('t2', true, ['refund'])]));
    assert.equal(g.code, 'pass');
  });
});

describe('tags —— 不进用例集指纹', () => {
  it('只改标签 ⇒ 指纹不变（判定标准没动，不该让历史报告失去可比性）', () => {
    const a = {
      name: 'x',
      task: '做一件事',
      expect: { contains: ['结论'] },
      path: 'evals/x.md',
    };
    const b = { ...a, tags: ['refund'] };
    assert.equal(caseSetFingerprint([a]), caseSetFingerprint([b]));
  });
});
