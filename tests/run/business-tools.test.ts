import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { discoverAssets } from '../../src/assets/discover.ts';
import type { AssetSet } from '../../src/assets/types.ts';
import { assemblyMenu } from '../../src/run/probe/menu-tree.ts';
import { StubWorld } from '../../src/run/stub/stub-world.ts';
import { buildTools, visibleStubs } from '../../src/run/assembly/tools.ts';

/**
 * 业务工具的范围（`businessTools`）与装配签名。
 *
 * 这组断言的来历（2026-12-01，rsi-knobs 真机）：桩此前无条件挂到**每个** agent，
 * 于是「角色边界」在评测里不存在 —— 入口自己能退款、能开通，既不需要委派也不需要
 * 技能，多 agent 结构在优化里被自己抹平（采纳后 `agent:access` 的命中全部消失）。
 * 同时 `tools` 只许减的旋钮永远无活可干。这两件事是同一个根因。
 *
 * 第二组断言盯的是**门槛能不能看见委派层**：上游只在 run 根记菜单签名，改子 agent
 * 的菜单它一动不动，于是 L2 的「声明菜单会变」会被判成没变。
 */

function dir(): string {
  return mkdtempSync(join(tmpdir(), 'harness-biz-'));
}

function stubFile(root: string, name: string, withSchema = false): void {
  mkdirSync(join(root, 'tools'), { recursive: true });
  writeFileSync(
    join(root, 'tools', `${name}.json`),
    JSON.stringify({
      name,
      description: `${name} 业务工具`,
      ...(withSchema ? { input: { id: 'string' } } : {}),
      returns: `${name} 已执行`,
    }),
    'utf8',
  );
}

function assetFile(
  root: string,
  kind: 'skills' | 'agents',
  name: string,
  fm: string[],
  body = '正文',
): void {
  mkdirSync(join(root, kind), { recursive: true });
  writeFileSync(
    join(root, kind, `${name}.md`),
    ['---', `name: ${name}`, 'version: 1', ...fm, '---', '', body].join('\n'),
    'utf8',
  );
}

function load(root: string): AssetSet {
  return discoverAssets({
    skills: join(root, 'skills'),
    agents: join(root, 'agents'),
    tools: join(root, 'tools'),
  });
}

function names(tools: readonly { name: string }[]): string[] {
  return tools.map((t) => t.name).sort();
}

/** 断言非空后取值 —— 比 `!` 好：失败时说清是哪一条夹具缺了 */
function need<T>(v: T | undefined, label: string): T {
  if (v === undefined) throw new Error(`夹具里缺 ${label}`);
  return v;
}

describe('businessTools：未声明 = 全部，声明了 = 精确清单', () => {
  it('声明了就只挂清单里的，且不影响技能', () => {
    const root = dir();
    stubFile(root, 'query_matrix');
    stubFile(root, 'apply_grant');
    assetFile(root, 'skills', 'kb_ops', ['description: 运维手册']);
    assetFile(root, 'agents', 'main', [
      'description: 入口',
      'tools: [kb_ops]',
      'businessTools: [query_matrix]',
    ]);
    const set = load(root);
    const tools = buildTools(need(set.agents[0], 'agent'), set, {}, new StubWorld());
    assert.deepEqual(names(tools), ['kb_ops', 'query_matrix']);
  });

  it('未声明 = 全部桩（缺省必须安全：少挂一个的症状是「模型说它没这个能力」）', () => {
    const root = dir();
    stubFile(root, 'a1');
    stubFile(root, 'a2');
    assetFile(root, 'agents', 'main', ['description: 入口']);
    const set = load(root);
    assert.deepEqual(names(buildTools(need(set.agents[0], 'agent'), set, {}, new StubWorld())), [
      'a1',
      'a2',
    ]);
  });

  it('`businessTools: []` = 一个业务工具都没有（纯对话角色）', () => {
    const root = dir();
    stubFile(root, 'a1');
    assetFile(root, 'agents', 'main', ['description: 入口', 'businessTools: []']);
    const set = load(root);
    assert.deepEqual(buildTools(need(set.agents[0], 'agent'), set, {}, new StubWorld()), []);
  });

  it('名字写错在加载期就炸（写错一个不会报错，只会安静地少一个工具）', () => {
    const root = dir();
    stubFile(root, 'query_matrix');
    assetFile(root, 'agents', 'main', ['description: 入口', 'businessTools: [query_matrx]']);
    assert.throws(() => load(root), /不存在的业务工具 "query_matrx"/);
  });

  it('重复项直接拒 —— 清单是集合语义', () => {
    const root = dir();
    stubFile(root, 'a1');
    assetFile(root, 'agents', 'main', ['description: 入口', 'businessTools: [a1, a1]']);
    assert.throws(() => load(root), /重复项 "a1"/);
  });

  it('子 agent 用自己那份，不继承父级', () => {
    const root = dir();
    stubFile(root, 'query_matrix');
    stubFile(root, 'apply_grant');
    assetFile(root, 'skills', 'grant_step', ['description: 开通流程']);
    assetFile(root, 'agents', 'main', [
      'description: 入口',
      'tools: []',
      'subagents: [access]',
      'businessTools: [query_matrix]',
    ]);
    assetFile(root, 'agents', 'access', [
      'description: 开通',
      'tools: [grant_step]',
      'businessTools: [apply_grant]',
    ]);
    const set = load(root);
    const menu = assemblyMenu(
      set,
      need(
        set.agents.find((a) => a.name === 'main'),
        'main',
      ),
    );
    // 可读树是 `父>子[孩子]`，父级自己那份单独列：`main[query_matrix,access]`
    assert.match(menu.names, /main\[query_matrix,access\]/);
    assert.match(menu.names, /access\[grant_step,apply_grant\]/);
    assert.doesNotMatch(menu.names, /access\[[^\]]*query_matrix/, '子级不继承父级的范围');
  });

  it('技能能在 agent 的范围之内再收一层（两层都要）', () => {
    const root = dir();
    stubFile(root, 'a1');
    stubFile(root, 'a2');
    stubFile(root, 'a3');
    assetFile(root, 'skills', 'narrow', ['description: 只读', 'businessTools: [a1]']);
    assetFile(root, 'agents', 'main', [
      'description: 入口',
      'tools: [narrow]',
      'businessTools: [a1, a2]',
    ]);
    const set = load(root);
    const skill = need(set.skills[0], 'skill');
    const agent = need(set.agents[0], 'agent');
    const agentScope = visibleStubs(agent, need(set.stubs, 'stubs'));
    assert.deepEqual(names(agentScope), ['a1', 'a2']);
    assert.deepEqual(names(visibleStubs(skill, agentScope)), ['a1'], '技能的 a3 也不该冒出来');
  });
});

describe('装配签名：看得见委派层', () => {
  function base(): { root: string; set: AssetSet } {
    const root = dir();
    stubFile(root, 'query_matrix');
    stubFile(root, 'apply_grant');
    assetFile(root, 'skills', 'grant_step', ['description: 开通流程']);
    assetFile(root, 'skills', 'bulk_request', ['description: 批量导入']);
    assetFile(root, 'agents', 'main', ['description: 入口', 'subagents: [access]']);
    assetFile(root, 'agents', 'access', ['description: 开通', 'tools: [grant_step, bulk_request]']);
    return { root, set: load(root) };
  }

  const rootOf = (set: AssetSet) =>
    need(
      set.agents.find((a) => a.name === 'main'),
      'main',
    );

  it('改子 agent 的 tools ⇒ 签名变（根菜单签名在这种情况下不会变）', () => {
    const { set } = base();
    const before = assemblyMenu(set, rootOf(set));
    const after = assemblyMenu(
      {
        ...set,
        agents: set.agents.map((a) =>
          a.name === 'access' ? { ...a, tools: ['grant_step'], toolsDeclared: true } : a,
        ),
      },
      rootOf(set),
    );
    assert.notEqual(after.hash, before.hash);
    assert.match(after.names, /access\[grant_step,/);
    assert.doesNotMatch(after.names, /access\[[^\]]*bulk_request/);
  });

  it('改子 agent 的 businessTools ⇒ 签名变（技能自己也一样）', () => {
    const { set } = base();
    const root = rootOf(set);
    const before = assemblyMenu(set, root);
    const noGrant = assemblyMenu(
      {
        ...set,
        agents: set.agents.map((a) =>
          a.name === 'access'
            ? { ...a, businessTools: ['query_matrix'], businessToolsDeclared: true }
            : a,
        ),
      },
      root,
    );
    assert.notEqual(noGrant.hash, before.hash);

    const skillNarrowed = assemblyMenu(
      {
        ...set,
        skills: set.skills.map((s) =>
          s.name === 'grant_step'
            ? { ...s, businessTools: ['query_matrix'], businessToolsDeclared: true }
            : s,
        ),
      },
      root,
    );
    assert.notEqual(skillNarrowed.hash, before.hash, '技能自己的范围也进签名');
  });

  it('改正文 / 改桩文件名顺序 ⇒ 签名不变（它只覆盖菜单）', () => {
    const { set } = base();
    const root = rootOf(set);
    const before = assemblyMenu(set, root);
    const bodyChanged = assemblyMenu(
      {
        ...set,
        skills: set.skills.map((s) => ({ ...s, body: `${s.body}\n补一句` })),
      },
      root,
    );
    assert.equal(bodyChanged.hash, before.hash);
    // 「同一套菜单换个书写顺序」不该算变化：桩集合倒序进来
    const reversed = assemblyMenu({ ...set, stubs: [...(set.stubs ?? [])].reverse() }, root);
    assert.equal(reversed.hash, before.hash);
  });

  it('签名里出现根菜单上的每一个名字（与 buildTools 交叉校验）', () => {
    const { set } = base();
    const root = rootOf(set);
    const menu = assemblyMenu(set, root);
    for (const tool of buildTools(root, set, {}, new StubWorld())) {
      assert.ok(
        menu.names.includes(tool.name),
        `装配挂上了 ${tool.name}，签名里却没有 —— 两处规则漂移了`,
      );
    }
  });
});

/**
 * H-3：父级收窄、子级未声明 ⇒ 权限被委派放大。
 *
 * 「未声明 = 全部」对「安静地少挂一个工具」是对的，但叠上「不继承」之后，在**权限**
 * 这个语义上产生反向效果：父级收得越紧，未声明的子级越宽 —— 而它完全静默。
 * 这里钉两件事：装配结果仍是「子级全给」（把当前行为写死，避免哪天悄悄改了），
 * 以及加载期会为这个组合说一句话。
 */
describe('父级收窄、子级未声明：装配照旧，但要说出来', () => {
  function project(): string {
    const root = dir();
    stubFile(root, 'apply_grant');
    stubFile(root, 'queue_import');
    assetFile(root, 'skills', 'grant_step', ['description: 开通流程']);
    // 入口只留 queue_import，子 agent 一个字都没写
    assetFile(root, 'agents', 'main', [
      'description: 入口',
      'tools: [grant_step]',
      'subagents: [access]',
      'businessTools: [queue_import]',
    ]);
    assetFile(root, 'agents', 'access', ['description: 处理权限变更']);
    return root;
  }

  it('装配结果：子 agent 拿到全部业务工具（当前语义，钉住）', () => {
    const set = load(project());
    const main = need(
      set.agents.find((a) => a.name === 'main'),
      'main',
    );
    const root = buildTools(main, set, {}, new StubWorld());
    assert.deepEqual(
      names(root).filter((n) => n === 'apply_grant' || n === 'queue_import'),
      ['queue_import'],
      '入口只该有那一个',
    );
    const access = need(
      set.agents.find((a) => a.name === 'access'),
      'access',
    );
    const child = buildTools(access, set, {}, new StubWorld());
    assert.deepEqual(
      names(child).filter((n) => n === 'apply_grant' || n === 'queue_import'),
      ['apply_grant', 'queue_import'],
      '未声明的子 agent 拿到全部 —— 这正是要说出来的那件事',
    );
  });

  it('加载期给出警告，点名父级与子级', () => {
    const set = load(project());
    const w = (set.warnings ?? []).join('\n');
    assert.match(w, /"main"/);
    assert.match(w, /"access"/);
    assert.match(w, /全部 2 个业务工具/);
  });

  it('子级也声明了 ⇒ 没有这条警告（不许对正确配置唠叨）', () => {
    const root = project();
    assetFile(root, 'agents', 'access', [
      'description: 处理权限变更',
      'businessTools: [apply_grant]',
    ]);
    const set = load(root);
    assert.equal(
      (set.warnings ?? []).some((x) => x.includes('"access"')),
      false,
    );
  });
});
