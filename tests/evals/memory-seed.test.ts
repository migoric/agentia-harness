import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scriptedClient } from '@migor/agentia';
import { discoverAssets } from '../../src/assets/discover.ts';
import { loadConfig } from '../../src/config/index.ts';
import { loadEvalCases } from '../../src/evals/case/load.ts';
import { seededStore } from '../../src/evals/run/attempt.ts';
import { runSuite } from '../../src/evals/run/run.ts';
import { caseSetFingerprint } from '../../src/evals/types.ts';

/**
 * 记忆**内容**预置 —— `memory_keys` 只说了「水合哪些键」，从空 store 里水合仍是空。
 *
 * 守的是同一类失真：业务 agent 的问题几乎都带历史（「上周投诉过一次」「金卡会员」）。
 * 没有种子时这类场景只能写进任务原文让模型自己演，测出来的不是「会不会用记忆」，
 * 而是「会不会顺着提示词编」。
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

function project(evalBody: string, seed?: unknown): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-memseed-'));
  const w = (rel: string, text: string): void => {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text, 'utf8');
  };
  w('agents/main.md', '---\ndescription: 主 agent\n---\n你是执行者。\n');
  w('evals/e1.md', evalBody);
  if (seed !== undefined) {
    w('evals/memory.json', typeof seed === 'string' ? seed : JSON.stringify(seed, null, 2));
  }
  return root;
}

describe('memory_seed —— 用例可以带着历史开跑', () => {
  it('顶层键就是水合的键（顺序保持文件里的顺序）', () => {
    const root = project(
      '---\nname: e1\nexpect_contains: 结论\nmemory_seed: memory.json\n---\n任务\n',
      { profile: { tier: 'gold' }, notes: ['上周投诉过物流'] },
    );
    const c = loadEvalCases(join(root, 'evals'))[0];
    assert.deepEqual(c?.memoryKeys, ['profile', 'notes']);
    assert.deepEqual(c?.memorySeed, { profile: { tier: 'gold' }, notes: ['上周投诉过物流'] });
  });

  it('写 memory_keys 时以显式声明为准（顺序也按它）', () => {
    const root = project(
      '---\nname: e1\nexpect_contains: 结论\n' +
        'memory_keys: [notes, profile]\nmemory_seed: memory.json\n---\n任务\n',
      { profile: { tier: 'gold' }, notes: ['上周投诉过物流'], other: 1 },
    );
    const c = loadEvalCases(join(root, 'evals'))[0];
    assert.deepEqual(c?.memoryKeys, ['notes', 'profile']);
    // 种子里多出来的键仍然存进 store（agent 自己 load 能得到），只是不预先水合
    assert.deepEqual(Object.keys(c?.memorySeed ?? {}), ['profile', 'notes', 'other']);
  });

  it('memory_keys 里有种子里没有的键 ⇒ 加载期就炸（否则会静默水合成「没有」）', () => {
    const root = project(
      '---\nname: e1\nexpect_contains: 结论\n' +
        'memory_keys: [notes, profile]\nmemory_seed: memory.json\n---\n任务\n',
      { notes: ['只有这一条'] },
    );
    assert.throws(() => loadEvalCases(join(root, 'evals')), /profile.*没有|没有.*profile/);
  });

  it('文件不存在 / 不是对象 / 空对象 都炸', () => {
    const missing = project(
      '---\nname: e1\nexpect_contains: 结论\nmemory_seed: nope.json\n---\n任务\n',
    );
    assert.throws(() => loadEvalCases(join(missing, 'evals')), /读不到记忆种子/);

    const arr = project(
      '---\nname: e1\nexpect_contains: 结论\nmemory_seed: memory.json\n---\n任务\n',
      '[]',
    );
    assert.throws(() => loadEvalCases(join(arr, 'evals')), /顶层必须是一个对象/);

    const empty = project(
      '---\nname: e1\nexpect_contains: 结论\nmemory_seed: memory.json\n---\n任务\n',
      {},
    );
    assert.throws(() => loadEvalCases(join(empty, 'evals')), /一个记忆键都没有/);

    const broken = project(
      '---\nname: e1\nexpect_contains: 结论\nmemory_seed: memory.json\n---\n任务\n',
      '{oops',
    );
    assert.throws(() => loadEvalCases(join(broken, 'evals')), /不是合法 JSON/);
  });

  it('键带首尾空白 ⇒ 炸（水合时查的是去空白后的名字，会静默丢失）', () => {
    const root = project(
      '---\nname: e1\nexpect_contains: 结论\nmemory_seed: memory.json\n---\n任务\n',
      { ' profile ': 1 },
    );
    assert.throws(() => loadEvalCases(join(root, 'evals')), /首尾有空白/);
  });

  it('种子内容进用例集指纹 —— 换起点就是换场景', () => {
    const a = project(
      '---\nname: e1\nexpect_contains: 结论\nmemory_seed: memory.json\n---\n任务\n',
      { profile: { tier: 'gold' } },
    );
    const b = project(
      '---\nname: e1\nexpect_contains: 结论\nmemory_seed: memory.json\n---\n任务\n',
      { profile: { tier: 'silver' } },
    );
    assert.notEqual(
      caseSetFingerprint(loadEvalCases(join(a, 'evals'))),
      caseSetFingerprint(loadEvalCases(join(b, 'evals'))),
    );
  });
});

describe('种子真的进了 store', () => {
  it('seededStore 里能读回种子的值（嵌套结构原样保留）', () => {
    const store = seededStore({ profile: { tier: 'gold', since: 2024 }, notes: ['a', 'b'] });
    // load 返回的是无原型对象（上游刻意如此：`__proto__` 键不会走 setter），
    // 展开成普通对象再比 —— 断言的是内容，不是原型
    assert.deepEqual(
      { ...store.load(['profile', 'notes']) },
      { profile: { tier: 'gold', since: 2024 }, notes: ['a', 'b'] },
    );
  });

  it('没有种子时是空 store（不是「有 store 但空」以外的任何东西）', () => {
    assert.deepEqual({ ...seededStore(undefined).load(['profile']) }, {});
  });

  it('agent 自己写的键与种子共存（种子不是只读的）', () => {
    const store = seededStore({ profile: { tier: 'gold' } });
    store.save({ lastRun: 'refund-42' });
    assert.deepEqual(Object.keys(store.load(['profile', 'lastRun'])).sort(), [
      'lastRun',
      'profile',
    ]);
  });

  it('报告里留下这条用例实际水合了哪些键', async () => {
    const root = project(
      '---\nname: e1\nexpect_contains: 结论\nmemory_seed: memory.json\n---\n任务\n',
      { profile: { tier: 'gold' } },
    );
    const config = loadConfig(root);
    const assets = discoverAssets({ skills: config.skillsDir, agents: config.agentsDir });
    const report = await runSuite({
      config,
      assets,
      client: scriptedClient([endTurn('结论')]),
    });
    assert.equal(report.passed, 1);
    assert.deepEqual(report.cases[0]?.memoryKeys, ['profile']);
  });
});
