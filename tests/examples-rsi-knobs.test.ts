import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { discoverAssets } from '../src/assets/discover.ts';
import { loadEvalCases } from '../src/evals/load.ts';

/**
 * `examples/rsi-knobs` 的形状守卫 —— 这个工程是**实验装置**，不是生产模板。
 *
 * 装置坏了的症状不是「跑不起来」，而是「跑起来了但结论不可用」：入口 agent 悄悄
 * 挂了全部技能，于是 L2「减一个技能」的提案改完毫无效果；用例里的桩名拼错一个字，
 * 于是 `expect_tools` 永远失败、RSI 去改一个不存在的问题。这两种故障都不会报错，
 * 只会让下一次真机跑的钱白花 —— 所以把它们钉成断言。
 *
 * 与 `rsi-complex` 的分工：那个工程测「该做没做」（omission），失败点在正文；
 * 这个工程测**结构旋钮**（L1 工具描述 / L2 工具表 / L3 模型），失败点在菜单。
 */
const ROOT = join(import.meta.dirname, '..', 'examples', 'rsi-knobs');

function load() {
  const assets = discoverAssets({
    skills: join(ROOT, 'skills'),
    agents: join(ROOT, 'agents'),
    tools: join(ROOT, 'tools'),
  });
  return { assets, cases: loadEvalCases(join(ROOT, 'evals')) };
}

describe('examples/rsi-knobs：形状', () => {
  it('3 个 agent / 6 个技能 / 5 个工具桩 —— 少于这个规模，三个旋钮里总有没活干的', () => {
    const { assets } = load();
    assert.equal(assets.agents.length, 3);
    assert.equal(assets.skills.length, 6);
    assert.equal(assets.stubs?.length, 5);
    assert.deepEqual(
      assets.agents.map((a) => a.name).sort(),
      ['access', 'dataops', 'triage'],
    );
  });

  it('入口 agent 一个技能都不挂 —— 否则 L2「减 access 的技能」会被入口旁路掉', () => {
    const { assets } = load();
    const triage = assets.agents.find((a) => a.name === 'triage');
    assert.ok(triage !== undefined);
    // 未声明 tools = 挂全部技能。那时 triage 手里也有 bulk_import，
    // 于是 r02 走的是入口自己的批量能力，减掉 access 的那一份完全不生效 ——
    // 提案会「验证通过」，而失败一条没修好。
    assert.equal(triage.toolsDeclared, true);
    assert.deepEqual(triage.tools, []);
    assert.deepEqual([...(triage.subagents ?? [])].sort(), ['access', 'dataops']);
  });

  it('L2 的干扰项确实躺在 access 的工具表里（不然这个旋钮无活可干）', () => {
    const { assets } = load();
    const access = assets.agents.find((a) => a.name === 'access');
    assert.ok(access !== undefined);
    assert.equal(access.toolsDeclared, true);
    assert.ok(access.tools.includes('bulk_import'));
    // 正解与干扰项都得在菜单上：只剩干扰项时 RSI 减掉它也无从「改对」，
    // 只剩正解时又没有可减的东西
    assert.ok(access.tools.includes('grant_access'));
  });

  it('agent 声明的技能名都真实存在（拼错一个 = 静默少挂一个能力）', () => {
    const { assets } = load();
    const skillNames = new Set(assets.skills.map((s) => s.name));
    for (const a of assets.agents) {
      for (const t of a.toolsDeclared ? a.tools : []) {
        assert.ok(skillNames.has(t), `${a.name} 挂了一个不存在的技能 "${t}"`);
      }
    }
  });
});

describe('examples/rsi-knobs：用例', () => {
  it('12 条，8 train + 4 holdout —— 两边同形状才谈得上泛化', () => {
    const { cases } = load();
    assert.equal(cases.length, 12);
    const train = cases.filter((c) => c.split !== 'holdout');
    const hold = cases.filter((c) => c.split === 'holdout');
    assert.equal(train.length, 8);
    assert.equal(hold.length, 4);
  });

  it('每条留出集用例都有同 tags 的训练集兄弟', () => {
    const { cases } = load();
    const trainTags = new Set(cases.filter((c) => c.split !== 'holdout').flatMap((c) => c.tags ?? []));
    for (const c of cases.filter((x) => x.split === 'holdout')) {
      const tags = c.tags ?? [];
      assert.ok(tags.length > 0, `${c.name} 没有 tags，无法与训练集配对`);
      assert.ok(
        tags.some((t) => trainTags.has(t)),
        `${c.name} 的 tags（${tags.join('/')}）在训练集里没有对应形状 —— 那它测的是「记住用例」`,
      );
    }
  });

  it('expect_tools 里每个名字都是真实技能或真实工具桩', () => {
    const { assets, cases } = load();
    const known = new Set([
      ...assets.skills.map((s) => s.name),
      ...(assets.stubs ?? []).map((s) => s.name),
    ]);
    for (const c of cases) {
      for (const t of c.expect.tools ?? []) {
        assert.ok(known.has(t), `${c.name}: expect_tools 里的 "${t}" 不存在`);
      }
    }
  });

  it('expect_effects 的每条断言都有桩真的会写它', () => {
    const { assets, cases } = load();
    const written = new Set<string>();
    for (const s of assets.stubs ?? []) {
      for (const e of s.effects ?? []) {
        if (e.kind === 'set') written.add(`${e.set}=${e.to}`);
      }
    }
    for (const c of cases) {
      for (const a of c.expect.effects ?? []) {
        assert.ok(
          written.has(`${a.path}=${String(a.value)}`),
          `${c.name}: 断言了 ${a.path}=${String(a.value)}，但没有任何桩会写它 —— ` +
            '这条用例永远失败，RSI 会去改一个不存在的问题',
        );
      }
    }
  });
});
