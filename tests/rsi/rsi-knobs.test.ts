import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { discoverAssets } from '../../src/assets/discover.ts';
import type { AgentAsset, SkillAsset } from '../../src/assets/types.ts';
import { HarnessError } from '../../src/errors.ts';
import { summarize } from '../../src/evals/report/report.ts';
import type { CaseResult, EvalReport } from '../../src/evals/types.ts';
import {
  applyKnob,
  type KnobGateContext,
  knobBlocked,
  knobKeys,
  knobUnconfirmed,
  normalizeTools,
  parseKnobLevel,
  validateKnob,
} from '../../src/rsi/propose/knobs.ts';
import { applySettings, parseProposalBody, revertAsset } from '../../src/rsi/propose/settings.ts';
import { applyPatch, renderFile, verifyProposal } from '../../src/rsi/verify/verify.ts';

/**
 * 结构旋钮（L1 description / L2 tools / L3 model）。
 *
 * 三条主题，每条都在防一种「看起来做了、其实没做」：
 * 1. **级别**：没开这一级却写进提案 ⇒ 整份拒（不是忽略）。悄悄接受一半会让提案者
 *    以为另一半也生效了。
 * 2. **前置条件**：测不出来的改动不许提。改了 description 却没有路由用例，门只会
 *    说「无变化」，而真实影响在下一批请求上才显形。
 * 3. **声明兑现**：说「菜单会变」就必须真的变。菜单签名没变却采纳，等于把噪声当收益
 *    写进账本。
 */

const dirs: string[] = [];
function workspace(): string {
  const d = mkdtempSync(join(tmpdir(), 'harness-knobs-'));
  dirs.push(d);
  return d;
}
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function agent(over: Partial<AgentAsset> = {}): AgentAsset {
  return {
    kind: 'agent',
    name: 'main',
    version: '1',
    description: '处理售后工单',
    body: '正文',
    fingerprint: 'f',
    path: '/x/main.md',
    model: undefined,
    tools: ['lookup_order', 'issue_refund'],
    toolsDeclared: true,
    businessTools: [],
    businessToolsDeclared: false,
    maxIterations: undefined,
    maxCostUsd: undefined,
    subagents: [],
    policyFields: {},
    retired: false,
    referencesOnDemand: false,
    ...over,
  };
}

function skill(over: Partial<SkillAsset> = {}): SkillAsset {
  return {
    kind: 'skill',
    name: 'triage',
    version: '1',
    description: '工单分类',
    body: '正文',
    fingerprint: 'f',
    path: '/x/triage.md',
    model: undefined,
    tools: [],
    toolsDeclared: false,
    businessTools: [],
    businessToolsDeclared: false,
    maxIterations: undefined,
    policyFields: {},
    retired: false,
    referencesOnDemand: false,
    ...over,
  };
}

function row(over: Partial<CaseResult> & { name: string }): CaseResult {
  return {
    task: 't',
    passed: true,
    failures: [],
    tokens: 10,
    costUsd: 0.01,
    iterations: 1,
    durationMs: 5,
    stopReason: 'end_turn',
    excerpt: '',
    skills: [],
    subagents: [],
    ...over,
  };
}

function report(cases: readonly CaseResult[], over: Partial<EvalReport> = {}): EvalReport {
  return { ...summarize(cases, 'fp', 'main'), ...over };
}

describe('级别解析', () => {
  it('缺省 0：不带 --knobs 就是历史行为', () => {
    assert.equal(parseKnobLevel(undefined), 0);
  });

  it('认 l1/l2/l3，也认裸数字', () => {
    assert.equal(parseKnobLevel('l1'), 1);
    assert.equal(parseKnobLevel('L3'), 3);
    assert.equal(parseKnobLevel('2'), 2);
  });

  it('写错就炸，不回落成 0 —— 静默回落的症状是「我明明开了 l2」', () => {
    assert.throws(() => parseKnobLevel('l4'), HarnessError);
    assert.throws(() => parseKnobLevel('tools'), HarnessError);
  });
});

describe('每一级放开哪些字段', () => {
  it('agent：L0 无旋钮，逐级加 description → tools → model', () => {
    assert.deepEqual(knobKeys(agent(), 0), []);
    assert.deepEqual(knobKeys(agent(), 1), ['description']);
    assert.deepEqual(knobKeys(agent(), 2), ['description', 'tools', 'businessTools']);
    assert.deepEqual(knobKeys(agent(), 3), ['description', 'tools', 'businessTools', 'model']);
  });

  it('skill 没有 tools / model，但有 businessTools（它自己能调业务工具）', () => {
    assert.deepEqual(knobKeys(skill(), 3), ['description', 'businessTools']);
  });
});

describe('tools 只许减', () => {
  it('减一个是合法的，写成 [a, b] 规范形态', () => {
    assert.equal(validateKnob('tools', 'lookup_order', agent(), 's'), '[lookup_order]');
    assert.equal(
      validateKnob('tools', '[lookup_order]', agent(), 's'),
      '[lookup_order]',
      '行内数组写法也要认（frontmatter 里就是它）',
    );
  });

  it('加一个能力直接拒 —— 加能力要走代码通道', () => {
    assert.throws(() => validateKnob('tools', 'new_tool', agent(), 's'), /只许减不许加/);
  });

  it('没声明过 tools 时不许减：那会把「跟随技能目录」换成一份固定清单', () => {
    assert.throws(
      () => validateKnob('tools', 'lookup_order', agent({ toolsDeclared: false }), 's'),
      /没声明过 tools/,
    );
  });

  it('一个都没减掉 ⇒ 拒（没有改动就没有可验证的东西）', () => {
    assert.throws(
      () => validateKnob('tools', '[lookup_order, issue_refund]', agent(), 's'),
      /完全相同/,
    );
  });

  it('重复项是写错了，不是「减两次」', () => {
    assert.throws(
      () => validateKnob('tools', '[lookup_order, lookup_order]', agent(), 's'),
      /重复/,
    );
  });

  it('skill 没有 tools 字段', () => {
    assert.throws(() => validateKnob('tools', 'x', skill(), 's'), /只有 agent 有/);
  });
});

describe('description', () => {
  it('一句话可以，段落不行', () => {
    assert.equal(validateKnob('description', ' 处理退款 ', agent(), 's'), '处理退款');
    assert.throws(() => validateKnob('description', 'a\nb', agent(), 's'), /单行/);
    assert.throws(() => validateKnob('description', '   ', agent(), 's'), /不能为空/);
  });

  it('过长会与装配层的截断不一致 —— 提案以为改了 A，模型看到的是 B', () => {
    assert.throws(() => validateKnob('description', 'x'.repeat(161), agent(), 's'), /过长/);
  });

  it('与现值相同 ⇒ 拒', () => {
    assert.throws(() => validateKnob('description', '处理售后工单', agent(), 's'), /没有改动/);
  });
});

describe('model', () => {
  it('写错的模型名要在这里挡住，而不是等第一次请求', () => {
    assert.throws(() => validateKnob('model', 'claude sonnet', agent(), 's'), /空白|特殊字符/);
    assert.throws(() => validateKnob('model', '', agent(), 's'), /不能为空/);
  });

  it('与现值相同 ⇒ 拒', () => {
    assert.throws(() => validateKnob('model', 'm-1', agent({ model: 'm-1' }), 's'), /没有改动/);
  });

  it('只对 agent 有效', () => {
    assert.throws(() => validateKnob('model', 'm-2', skill(), 's'), /只有 agent/);
  });
});

describe('提案 frontmatter：级别不够就整份拒', () => {
  const withDesc = '---\ndescription: 处理退款工单\ntools: [lookup_order]\n---\n正文';

  it('L0 下写 description ⇒ 拒，并说清要开哪一级', () => {
    assert.throws(() => parseProposalBody(withDesc, agent(), 's'), /L1 结构旋钮/);
  });

  it('L1 只放开 description，tools 仍然拒', () => {
    assert.throws(() => parseProposalBody(withDesc, agent(), 's', 1), /L2 结构旋钮/);
  });

  it('L2 下两者都能写，tools 被规范化成数组形态', () => {
    const p = parseProposalBody(withDesc, agent(), 's', 2);
    assert.equal(p.settings.description, '处理退款工单');
    assert.equal(p.settings.tools, '[lookup_order]');
  });

  it('expect_menu_change 是提案元数据，不落进资产；没有 tools 时声明它是假的', () => {
    const p = parseProposalBody(
      '---\ntools: [lookup_order]\nexpect_menu_change: true\n---\n正文',
      agent(),
      's',
      2,
    );
    assert.equal(p.expectMenuChange, true);
    assert.equal(p.settings.expect_menu_change, undefined);
    assert.throws(
      () =>
        parseProposalBody(
          '---\ndescription: 另一个描述\nexpect_menu_change: true\n---\n正文',
          agent(),
          's',
          2,
        ),
      /没改 tools/,
    );
  });

  it('非白名单字段的纪律没被放松（name / subagents 仍然整份拒）', () => {
    assert.throws(
      () => parseProposalBody('---\nsubagents: [x]\n---\n正文', agent(), 's', 3),
      /非白名单字段/,
    );
  });

  it('L0 的数值策略照旧（不许因为加旋钮把老路挡死）', () => {
    const p = parseProposalBody('---\nmaxIterations: 7\n---\n正文', agent(), 's');
    assert.equal(p.settings.maxIterations, '7');
  });

  it('块数组形态的 tools 也能读（人写的提案会长这样）', () => {
    const p = parseProposalBody('---\ntools:\n  - lookup_order\n---\n正文', agent(), 's', 2);
    assert.equal(p.settings.tools, '[lookup_order]');
  });
});

describe('前置条件：测不出来的改动不许提', () => {
  const base = (over: Partial<EvalReport> = {}): EvalReport => report([row({ name: 'a' })], over);

  it('agent 的 description：没有 route 用例 ⇒ 拒（改了也没人看得见）', () => {
    const reason = knobBlocked(
      { description: '新描述' },
      {
        target: 'agent:main',
        asset: agent(),
        baseline: base(),
        repeat: 1,
        expectMenuChange: undefined,
      },
    );
    assert.match(reason ?? '', /没有一条用例声明 route/);
  });

  it('agent 的 description：有 route 用例 ⇒ 放行', () => {
    const b = base({
      routeCases: 2,
      routeAccuracy: 1,
      routeSlices: [{ route: 'main', cases: 2, hit: 2, accuracy: 1 }],
    });
    assert.equal(
      knobBlocked(
        { description: '新描述' },
        {
          target: 'agent:main',
          asset: agent(),
          baseline: b,
          repeat: 1,
          expectMenuChange: undefined,
        },
      ),
      undefined,
    );
  });

  it('skill 的 description：这一轮一次没被调用 ⇒ 拒', () => {
    const reason = knobBlocked(
      { description: '新描述' },
      {
        target: 'skill:triage',
        asset: skill(),
        baseline: base({ skillHits: [] }),
        repeat: 1,
        expectMenuChange: undefined,
      },
    );
    assert.match(reason ?? '', /一次都没被调用/);
  });

  it('skill 的 description：被调用过 ⇒ 放行', () => {
    const b = base({ skillHits: [{ target: 'skill:triage', cases: ['a'] }] });
    assert.equal(
      knobBlocked(
        { description: '新描述' },
        {
          target: 'skill:triage',
          asset: skill(),
          baseline: b,
          repeat: 1,
          expectMenuChange: undefined,
        },
      ),
      undefined,
    );
  });

  it('tools：没声明 expect_menu_change ⇒ 拒', () => {
    const reason = knobBlocked(
      { tools: '[lookup_order]' },
      {
        target: 'agent:main',
        asset: agent(),
        baseline: base({ menuHashes: ['h1'] }),
        repeat: 1,
        expectMenuChange: undefined,
      },
    );
    assert.match(reason ?? '', /expect_menu_change/);
  });

  it('tools：基线没有装配签名 ⇒ 拒（改完没法确认生效）', () => {
    const reason = knobBlocked(
      { tools: '[lookup_order]' },
      {
        target: 'agent:main',
        asset: agent(),
        baseline: base(),
        repeat: 1,
        expectMenuChange: true,
      },
    );
    assert.match(reason ?? '', /装配签名/);
  });

  it('businessTools：同一条门槛（声明 + 基线签名），且要求真的减少', () => {
    const ctx = {
      target: 'agent:access',
      asset: agent({ businessTools: ['a', 'b'], businessToolsDeclared: true }),
      baseline: base({ assemblyHashes: ['x1'] }),
      repeat: 1,
    };
    assert.match(
      knobBlocked({ businessTools: '[a]' }, { ...ctx, expectMenuChange: undefined }) ?? '',
      /expect_menu_change/,
    );
    assert.equal(
      knobBlocked({ businessTools: '[a]' }, { ...ctx, expectMenuChange: true }),
      undefined,
    );
    assert.match(
      knobBlocked({ businessTools: '[a]' }, { ...ctx, expectMenuChange: true, baseline: base() }) ??
        '',
      /装配签名/,
    );
  });

  it('model：--repeat 2 ⇒ 拒；3 ⇒ 放行（n=2 分不出模型差异与噪声）', () => {
    const ctx = {
      target: 'agent:main',
      asset: agent(),
      baseline: base(),
      expectMenuChange: undefined,
    };
    assert.match(knobBlocked({ model: 'm-2' }, { ...ctx, repeat: 2 }) ?? '', /repeat ≥ 3/);
    assert.equal(knobBlocked({ model: 'm-2' }, { ...ctx, repeat: 3 }), undefined);
  });
});

describe('声明兑现：装配签名必须真的变', () => {
  const b = report([row({ name: 'a' })], { assemblyHashes: ['h1'] });

  it('两份装配一模一样 ⇒ 未兑现（这一轮的收益跟删除无关）', () => {
    const c = report([row({ name: 'a' })], { assemblyHashes: ['h1'] });
    assert.match(knobUnconfirmed({ tools: '[lookup_order]' }, b, c) ?? '', /完全相同/);
  });

  it('装配变了 ⇒ 兑现', () => {
    const c = report([row({ name: 'a' })], { assemblyHashes: ['h2'] });
    assert.equal(knobUnconfirmed({ tools: '[lookup_order]' }, b, c), undefined);
  });

  it('根菜单没变、装配变了也算兑现（改动落在委派层）', () => {
    // 这正是 0.8.0 要修的形状：给子 agent 减一个技能，`tools.menuHash` 一动不动，
    // 而修复恰恰发生了。用根签名当门槛会把这一轮判成「工具表没变」。
    const c = report([row({ name: 'a' })], { menuHashes: ['h1'], assemblyHashes: ['h2'] });
    const baseline = report([row({ name: 'a' })], { menuHashes: ['h1'], assemblyHashes: ['h1'] });
    assert.equal(knobUnconfirmed({ tools: '[lookup_order]' }, baseline, c), undefined);
  });

  it('候选没有装配签名 ⇒ 不能确认（可能整批都没跑起来）', () => {
    const c = report([row({ name: 'a' })]);
    assert.match(knobUnconfirmed({ tools: '[lookup_order]' }, b, c) ?? '', /无法确认/);
  });

  it('没改工具表就与菜单无关（不许把无关提案拒掉）', () => {
    const c = report([row({ name: 'a' })], { assemblyHashes: ['h1'] });
    assert.equal(knobUnconfirmed({ maxIterations: '3' }, b, c), undefined);
    assert.equal(knobUnconfirmed({ description: 'x' }, b, c), undefined);
  });
});

describe('落盘：内存 patched 资产与文件是同一份推导', () => {
  it('旋钮改的是运行时字段，renderFile 写的是 frontmatter', () => {
    const root = workspace();
    mkdirSync(join(root, 'agents'), { recursive: true });
    writeFileSync(
      join(root, 'agents', 'main.md'),
      ['---', 'name: main', 'version: 1', 'description: 旧描述', 'tools: [a, b]', '---', ''].join(
        '\n',
      ) + '正文\n',
      'utf8',
    );
    // `tools: [a, b]` 要指向真的技能（H-8：未知名字在加载期就拒）
    for (const n of ['a', 'b']) {
      mkdirSync(join(root, 'skills'), { recursive: true });
      writeFileSync(
        join(root, 'skills', `${n}.md`),
        `---\nname: ${n}\ndescription: 技能 ${n}\n---\n正文\n`,
        'utf8',
      );
    }
    const assets = discoverAssets({ skills: join(root, 'skills'), agents: join(root, 'agents') });
    const patched = applyPatch(assets, {
      target: 'agent:main',
      before: '正文',
      after: '正文改过',
      settings: { description: '新描述', tools: '[a]' },
    });
    const a = patched.agents[0];
    assert.equal(a?.description, '新描述');
    assert.deepEqual(a?.tools, ['a']);
    // 落盘与采纳同一条路径：`renderFile` 才是写文件的那一步（`applyPatch` 只用它算指纹）
    writeFileSync(
      join(root, 'agents', 'main.md'),
      renderFile(join(root, 'agents', 'main.md'), '正文改过', {
        description: '新描述',
        tools: '[a]',
      }),
      'utf8',
    );
    const text = readFileSync(join(root, 'agents', 'main.md'), 'utf8');
    assert.match(text, /description: 新描述/);
    assert.match(text, /tools: \[a\]/);
  });

  it('resolve 的逆操作（revertAsset）把字段退回，包括「原来没写」的删掉', () => {
    const before = agent({ description: '旧描述', model: undefined });
    const after = applySettings(before, { description: '新描述', model: 'm-2' });
    const back = revertAsset(
      after,
      { description: '新描述', model: 'm-2' },
      { description: '旧描述' },
    );
    assert.equal(back.description, '旧描述');
    assert.equal(back.model, undefined);
  });

  it('tools 原来是「未声明」时，退回也必须回到未声明（空数组是另一个意思）', () => {
    const before = agent({ toolsDeclared: false, tools: [] });
    const after = applySettings(before, { tools: '[lookup_order]' });
    const back = revertAsset(after, { tools: '[lookup_order]' }, {});
    assert.equal(back.toolsDeclared, false);
    assert.deepEqual(back.tools, []);
  });
});

describe('验证入口：前置条件不满足时连评测都不跑', () => {
  it('L1 描述 + 没有路由用例 ⇒ verifyProposal 直接拒（不花钱）', async () => {
    const root = workspace();
    mkdirSync(join(root, 'agents'), { recursive: true });
    writeFileSync(
      join(root, 'agents', 'main.md'),
      ['---', 'name: main', 'version: 1', 'description: 旧描述', 'tools: [a, b]', '---', ''].join(
        '\n',
      ) + '正文\n',
      'utf8',
    );
    // `tools: [a, b]` 要指向真的技能（H-8：未知名字在加载期就拒）
    for (const n of ['a', 'b']) {
      mkdirSync(join(root, 'skills'), { recursive: true });
      writeFileSync(
        join(root, 'skills', `${n}.md`),
        `---\nname: ${n}\ndescription: 技能 ${n}\n---\n正文\n`,
        'utf8',
      );
    }
    const assets = discoverAssets({ skills: join(root, 'skills'), agents: join(root, 'agents') });
    await assert.rejects(
      verifyProposal({
        config: {
          root,
          evalsDir: join(root, 'evals'),
          skillsDir: join(root, 'skills'),
          agentsDir: join(root, 'agents'),
          workspaceDir: join(root, '.workspace'),
          pricing: {},
        } as never,
        assets,
        baseline: report([row({ name: 'a' })]),
        proposal: {
          id: 'p1',
          modeId: 'm',
          kind: 'wrong_answer',
          rationale: 'r',
          layer: 'L1',
          patch: {
            target: 'agent:main',
            before: '正文',
            after: '正文',
            settings: { description: '新描述' },
          },
        },
      }),
      /没有一条用例声明 route/,
    );
  });
});

describe('normalizeTools', () => {
  it('三种写法都归一成 [a, b]', () => {
    assert.equal(normalizeTools('a, b'), '[a, b]');
    assert.equal(normalizeTools('[a b]'), '[a, b]');
    assert.equal(normalizeTools(' a ,b '), '[a, b]');
  });
});

describe('applyKnob 直接改资产字段', () => {
  it('description / tools / model 都改到运行时字段上', () => {
    const a = applyKnob(applyKnob(agent(), 'tools', '[lookup_order]'), 'model', 'm-3');
    assert.deepEqual(a.tools, ['lookup_order']);
    assert.equal(a.toolsDeclared, true);
    assert.equal((a as AgentAsset).model, 'm-3');
  });
});

describe('renderFile 的 frontmatter 覆盖', () => {
  it('只改值那一行，其余行（含注释与顺序）逐字保留', () => {
    const root = workspace();
    const path = join(root, 'a.md');
    writeFileSync(
      path,
      ['---', 'name: a', 'description: 旧 # 说明', 'version: 2', '---', '', '正文'].join('\n'),
      'utf8',
    );
    const out = renderFile(path, '新正文', { description: '新' });
    assert.match(out, /description: 新 # 说明/);
    assert.match(out, /version: 2/);
    assert.match(out, /新正文/);
  });
});

describe('applyPatch 与环境（工具桩）', () => {
  /**
   * 桩不是补丁的目标，而是**环境**。补丁只换掉一个 skill/agent 的正文与字段，
   * 世界必须原样过去。
   *
   * 这条曾经真的漏了：`applyPatch` 只返回 `{skills, agents, fingerprint}`，
   * 候选侧的资产集里没有 `stubs`，于是每条带 `expect_effects` 的用例在**验证**这一步
   * 被判「工程里没有工具桩（tools/*.json）」—— 而桩就在磁盘上、基线也跑得通。
   * 表现是「4 个提案全被拒，理由全是让我去写一个已经存在的桩」（2026-11-30 真机）。
   */
  it('把工具桩原样带过去，且指纹按同一口径把桩算进去', () => {
    const root = workspace();
    mkdirSync(join(root, 'agents'), { recursive: true });
    mkdirSync(join(root, 'tools'), { recursive: true });
    writeFileSync(
      join(root, 'agents', 'main.md'),
      '---\nname: main\ndescription: 主 agent\nversion: 1\n---\n\n正文\n',
      'utf8',
    );
    writeFileSync(
      join(root, 'tools', 'get_invoice.json'),
      JSON.stringify({
        name: 'get_invoice',
        description: '查发票',
        input: { invoiceId: 'string' },
        returns: '发票 {{args.invoiceId}} 存在',
      }),
      'utf8',
    );

    const assets = discoverAssets({
      skills: join(root, 'skills'),
      agents: join(root, 'agents'),
      tools: join(root, 'tools'),
    });
    assert.equal(assets.stubs?.length, 1, '前提：discoverAssets 扫到了桩');

    const patched = applyPatch(assets, { target: 'agent:main', before: '正文', after: '正文改过' });
    assert.equal(patched.stubs?.length, 1, '补丁不该把桩丢掉');
    assert.equal(patched.stubs?.[0]?.name, 'get_invoice');
    assert.notEqual(patched.fingerprint, assets.fingerprint, '正文变了，指纹必须变');

    // 指纹口径：正文一字不改时，applyPatch 算出来的必须与 discoverAssets 一致。
    // 不一致就意味着「同一套资产有两个指纹」，而报告里的指纹是唯一凭据。
    const noop = applyPatch(assets, { target: 'agent:main', before: '正文', after: '正文' });
    assert.equal(noop.fingerprint, assets.fingerprint);
  });
});

/**
 * H-2：本地 runner 的路由恒等，改 description 在本地**不可观测**。
 *
 * 旧前置只看「有没有 route 用例」。照它做（写一条 route 用例、用本地 runner 跑）
 * 之后门会放行、账本写「已验证」，而这次改动对真实路由的影响一个像素都没测到 ——
 * 报告里的 routeAccuracy 是个常数。
 */
describe('L1 description：本地 runner 下不可观测', () => {
  const ctx = (over: Partial<EvalReport>) => ({
    target: 'agent:main',
    asset: agent(),
    baseline: report([row({ name: 'a' })], over),
    repeat: 1,
    expectMenuChange: undefined,
  });

  it('本地报告（routeObservable=false）即使有 route 用例也拒，理由点名本地', () => {
    const reason = knobBlocked(
      { description: '新的描述' },
      ctx({ routeCases: 4, routeAccuracy: 1, routeObservable: false }),
    );
    assert.match(reason ?? '', /本地/);
    assert.match(reason ?? '', /--remote/);
  });

  it('远程报告（routeObservable=true）+ 有 route 用例 ⇒ 放行', () => {
    assert.equal(
      knobBlocked(
        { description: '新的描述' },
        ctx({ routeCases: 4, routeAccuracy: 1, routeObservable: true }),
      ),
      undefined,
    );
  });

  it('老报告没有这个字段 ⇒ 按「不知道」处理，仍看 route 用例（不误拒）', () => {
    assert.equal(
      knobBlocked({ description: '新的描述' }, ctx({ routeCases: 4, routeAccuracy: 1 })),
      undefined,
    );
  });

  it('没有 route 用例时，文案不再教人「写一条 route 再开 l1」这条死路', () => {
    const reason = knobBlocked({ description: 'x' }, ctx({ routeCases: 0 }));
    assert.match(reason ?? '', /恒等/);
  });
});

/**
 * H-6：L3 换模型必须换到**有单价**的模型上。
 *
 * 未定价的后果是三件静默失效：报告里没有 `$`、回归门的成本判据退回 token、
 * `--max-cost` 不生效 —— 而 L3 恰恰是最该按钱看的档位。换过去之后再发现，
 * 那一轮的钱已经花了。
 */
describe('L3 换模型：未定价的要拒', () => {
  const ctx = (over: Partial<KnobGateContext> = {}): KnobGateContext => ({
    target: 'agent:main',
    asset: agent({ model: 'old-model' }),
    baseline: report([row({ name: 'a' })]),
    repeat: 3,
    expectMenuChange: undefined,
    ...over,
  });

  it('未定价 ⇒ 拒，理由说清成本门会失效', () => {
    const reason = knobBlocked(
      { model: 'mystery-model' },
      ctx({ modelPriced: (m) => m === 'priced-model' }),
    );
    assert.match(reason ?? '', /不在价格表里/);
    assert.match(reason ?? '', /--max-cost/);
  });

  it('有定价 ⇒ 放行', () => {
    assert.equal(
      knobBlocked({ model: 'priced-model' }, ctx({ modelPriced: (m) => m === 'priced-model' })),
      undefined,
    );
  });

  it('调用方不知道定价（库用户 / 老夹具）⇒ 不误拒', () => {
    assert.equal(knobBlocked({ model: 'mystery-model' }, ctx()), undefined);
  });

  it('--repeat 仍是最先判的那一条（两条理由不会互相掩盖）', () => {
    const reason = knobBlocked(
      { model: 'mystery-model' },
      ctx({ repeat: 1, modelPriced: () => false }),
    );
    assert.match(reason ?? '', /--repeat/);
  });
});
