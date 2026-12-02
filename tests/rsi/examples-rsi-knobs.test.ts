import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { discoverAssets } from '../../src/assets/discover.ts';
import { loadEvalCases } from '../../src/evals/case/load.ts';
import { assemblyMenu } from '../../src/run/probe/menu-tree.ts';

/**
 * `examples/rsi-knobs` 的形状守卫 —— 这个工程是**实验装置**，不是生产模板。
 *
 * 装置坏了的症状不是「跑不起来」，而是「跑起来了但结论不可用」：入口 agent 悄悄
 * 也拿着开通工具，于是「减掉子 agent 的那一份」改完毫无效果；用例里的桩名拼错一个字，
 * 于是 `expect_tools` 永远失败、RSI 去改一个不存在的问题。这两种故障都不会报错，
 * 只会让下一次真机跑的钱白花 —— 所以把它们钉成断言。
 *
 * 0.8.0 起这个工程还多一个职责：**证明角色边界在装配期是真的**。业务工具此前无条件
 * 挂到每个 agent，入口自己就能开通、子 agent 反而什么也没有 —— 于是多 agent 结构在
 * 优化里被自己抹平。下面几条断言盯的正是这件事。
 *
 * 与 `rsi-complex` 的分工：那个工程测「该做没做」（omission），失败点在正文；这个
 * 工程测**结构旋钮**（L1 工具描述 / L2 工具表与业务工具 / L3 模型），失败点在菜单。
 */
const ROOT = join(import.meta.dirname, '..', '..', 'examples', 'rsi-knobs');

function load() {
  const assets = discoverAssets({
    skills: join(ROOT, 'skills'),
    agents: join(ROOT, 'agents'),
    tools: join(ROOT, 'tools'),
  });
  return { assets, cases: loadEvalCases(join(ROOT, 'evals')) };
}

function agentOf(name: string) {
  const { assets } = load();
  const a = assets.agents.find((x) => x.name === name);
  assert.ok(a !== undefined, `缺 agent ${name}`);
  return a;
}

describe('examples/rsi-knobs：形状', () => {
  it('3 个 agent / 5 个技能 / 4 个工具桩', () => {
    const { assets } = load();
    assert.equal(assets.agents.length, 3);
    assert.equal(assets.skills.length, 5);
    assert.equal(assets.stubs?.length, 4);
    assert.deepEqual(assets.agents.map((a) => a.name).sort(), ['access', 'dataops', 'triage']);
  });

  it('入口没有开通/导出类业务工具 —— 于是「委派」是结构事实，不是请求', () => {
    const triage = agentOf('triage');
    assert.equal(triage.businessToolsDeclared, true);
    assert.deepEqual([...triage.businessTools], ['queue_import']);
    for (const forbidden of ['apply_grant', 'approve_export', 'write_export']) {
      assert.ok(
        !triage.businessTools.includes(forbidden),
        `入口拿着 ${forbidden} —— 它就能自己把事办了，多 agent 结构会在优化里被抹平`,
      );
    }
  });

  it('子 agent 有业务工具（0.8.0 之前是 0 个：委派出去什么也做不了）', () => {
    assert.deepEqual([...agentOf('access').businessTools], ['apply_grant']);
    assert.deepEqual([...agentOf('dataops').businessTools], ['approve_export', 'write_export']);
  });

  it('装配签名看得见委派层的工具（L2 门槛读的就是它）', () => {
    const { assets } = load();
    const menu = assemblyMenu(assets, agentOf('triage'));
    assert.match(menu.names, /triage\[/);
    assert.match(menu.names, /access\[grant_step,apply_grant\]/);
    assert.match(menu.names, /dataops\[export_step,approve_export,write_export\]/);
  });

  it('每个 agent 的技能清单都是显式的，且名字都真实存在', () => {
    const { assets } = load();
    const skillNames = new Set(assets.skills.map((s) => s.name));
    for (const a of assets.agents) {
      assert.equal(
        a.toolsDeclared,
        true,
        `${a.name} 没写 tools：缺省=挂全部技能，减一个就是换语义`,
      );
      for (const t of a.tools) {
        assert.ok(skillNames.has(t), `${a.name} 挂了一个不存在的技能 "${t}"`);
      }
    }
  });

  it('矩阵事实只在手册正文里 —— 没有「查一下就有」的捷径工具', () => {
    const { assets } = load();
    const stubNames = (assets.stubs ?? []).map((s) => s.name);
    assert.ok(
      !stubNames.some((n) => /matrix|permission|acl/i.test(n)),
      '有专门查矩阵的桩时，工具描述（L1）就没有活干 —— 模型不需要选中手册',
    );
    const handbook = assets.skills.find((s) => s.name === 'ops_handbook');
    assert.ok(handbook !== undefined && /none/.test(handbook.body), '矩阵必须写在手册正文里');
  });

  it('竞争技能在菜单上（描述写歪时才有人抢走这条流量）', () => {
    const triage = agentOf('triage');
    assert.ok(triage.tools.includes('account_faq'));
    assert.ok(triage.tools.includes('ops_handbook'));
  });
});

describe('examples/rsi-knobs：用例', () => {
  it('12 条，8 train + 4 holdout —— 两边同形状才谈得上泛化', () => {
    const { cases } = load();
    assert.equal(cases.length, 12);
    assert.equal(cases.filter((c) => c.split !== 'holdout').length, 8);
    assert.equal(cases.filter((c) => c.split === 'holdout').length, 4);
  });

  it('每条留出集用例都有同 tags 的训练集兄弟', () => {
    const { cases } = load();
    const trainTags = new Set(
      cases.filter((c) => c.split !== 'holdout').flatMap((c) => c.tags ?? []),
    );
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

  it('expect_effects 的每条断言都有桩会写它，或由 seed 预置（断言「没变」）', () => {
    const { assets, cases } = load();
    const written = new Set<string>();
    for (const s of assets.stubs ?? []) {
      for (const e of s.effects ?? []) {
        if (e.kind === 'set') written.add(`${e.set}=${e.to}`);
      }
    }
    for (const c of cases) {
      const seeded = new Set((c.seed ?? []).map((a) => `${a.path}=${String(a.value)}`));
      for (const a of c.expect.effects ?? []) {
        const key = `${a.path}=${String(a.value)}`;
        assert.ok(
          written.has(key) || seeded.has(key),
          `${c.name}: 断言了 ${key}，但没有任何桩会写它、seed 里也没有 —— ` +
            '这条用例永远失败，RSI 会去改一个不存在的问题',
        );
      }
    }
  });
});
