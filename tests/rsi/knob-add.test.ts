import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ToolStubAsset } from '../../src/assets/tool-stub.ts';
import type { AgentAsset, AssetSet, SkillAsset } from '../../src/assets/types.ts';
import { summarize } from '../../src/evals/report/report.ts';
import type { CaseResult, EvalReport } from '../../src/evals/types.ts';
import {
  addBlocked,
  type CapabilityMenu,
  evidenceProblem,
  menuOf,
  nameProblem,
  sameNameSet,
} from '../../src/rsi/propose/knob-add.ts';
import { knobBlocked, validateKnob } from '../../src/rsi/propose/knobs.ts';
import { settingFacts } from '../../src/rsi/propose/setting-facts.ts';
import { revertAsset } from '../../src/rsi/propose/settings.ts';
import { assemblyMenu } from '../../src/run/probe/menu-tree.ts';

/**
 * 受控的「加」通道（S2）。
 *
 * 这一组测试守的是一条**双向**纪律：
 * - 松的那一侧：以前「只许减」，于是 omission 类失败只能靠改主 agent 的正文去打补丁结构；
 * - 紧的那一侧：放开之后不许变成「模型想加什么就加什么」—— 名字必须真的存在，而且那个
 *   资产必须在本轮失败用例里真的走过。
 *
 * 每条拒因都单独钉一条：四条前置共用一句错误信息时，人修的时候不知道该改哪里。
 */

function skill(over: Partial<SkillAsset> = {}): SkillAsset {
  return {
    kind: 'skill',
    name: 'lookup_order',
    version: '1',
    description: '查订单',
    body: '正文',
    fingerprint: 'f',
    path: '/x/lookup_order.md',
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

function agent(over: Partial<AgentAsset> = {}): AgentAsset {
  return {
    kind: 'agent',
    name: 'access',
    version: '1',
    description: '权限处理',
    body: '正文',
    fingerprint: 'f',
    path: '/x/access.md',
    model: undefined,
    tools: ['lookup_order'],
    toolsDeclared: true,
    businessTools: ['lookup_invoice'],
    businessToolsDeclared: true,
    maxIterations: undefined,
    maxCostUsd: undefined,
    subagents: [],
    policyFields: {},
    retired: false,
    referencesOnDemand: false,
    ...over,
  };
}

function stub(name: string): ToolStubAsset {
  return {
    name,
    description: `${name} 桩`,
    inputSchema: undefined,
    returns: 'ok',
    effects: [],
    notFound: undefined,
    normalize: {},
    approval: undefined,
    latencyMs: 0,
    fingerprint: 'f',
    path: `/x/tools/${name}.json`,
  };
}

/** 工程：两个现役技能 + 一个退役技能；两个桩；`main` 委派给 `access` */
function assets(over: Partial<AssetSet> = {}): AssetSet {
  return {
    skills: [
      skill(),
      skill({ name: 'issue_refund', path: '/x/issue_refund.md' }),
      skill({ name: 'legacy', retired: true, path: '/x/legacy.md' }),
    ],
    agents: [agent({ name: 'main', subagents: ['access'] }), agent()],
    stubs: [stub('lookup_invoice'), stub('apply_grant')],
    fingerprint: 'fp',
    ...over,
  };
}

function menu(over: Partial<CapabilityMenu> = {}): CapabilityMenu {
  return { ...menuOf(assets()), ...over };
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
  return { ...summarize(cases, 'fp', 'main'), assemblyHashes: ['h1'], ...over };
}

/** 一条「access 空手」的失败用例 —— 加能力的典型证据 */
function failedWithAccess(over: Partial<CaseResult> = {}): EvalReport {
  return report([
    row({ name: 'b02', passed: false, subagents: ['access'], failures: ['外部状态没变'], ...over }),
    row({ name: 'b01', passed: true }),
  ]);
}

describe('名字这一层：只准加工程里已经存在的', () => {
  it('现役技能可以加', () => {
    assert.equal(nameProblem('tools', 'issue_refund', menu()), undefined);
  });

  it('退役技能拒 —— 退役就是从工具表消失，加回去装配不会变', () => {
    assert.match(nameProblem('tools', 'legacy', menu()) ?? '', /已经退役/);
  });

  it('子 agent 名不能写进 tools（它走 subagents）', () => {
    assert.match(nameProblem('tools', 'access', menu()) ?? '', /subagents/);
  });

  it('凭空发明的技能名拒，并把现役清单摊开', () => {
    const why = nameProblem('tools', 'draft_report', menu()) ?? '';
    assert.match(why, /工程里没有技能 "draft_report"/);
    assert.match(why, /lookup_order \/ issue_refund/);
  });

  it('businessTools 只认工具桩，不认技能名', () => {
    assert.equal(nameProblem('businessTools', 'apply_grant', menu()), undefined);
    assert.match(nameProblem('businessTools', 'issue_refund', menu()) ?? '', /工具桩/);
  });

  it('清单来自资产集本身（退役的进 retiredSkills，不进可加清单）', () => {
    const m = menuOf(assets());
    assert.deepEqual(m.skills, ['lookup_order', 'issue_refund']);
    assert.deepEqual(m.retiredSkills, ['legacy']);
    assert.deepEqual(m.agents, ['main', 'access']);
    assert.deepEqual(m.businessTools, ['lookup_invoice', 'apply_grant']);
  });
});

describe('validateKnob：有清单时可加，没清单时只许减', () => {
  it('加一个现役技能 ⇒ 合法，写成规范形态', () => {
    assert.equal(
      validateKnob('tools', 'lookup_order, issue_refund', agent(), 's', menu()),
      '[lookup_order, issue_refund]',
    );
  });

  it('加一个已有的桩到 businessTools ⇒ 合法', () => {
    assert.equal(
      validateKnob('businessTools', '[lookup_invoice, apply_grant]', agent(), 's', menu()),
      '[lookup_invoice, apply_grant]',
    );
  });

  it('替换（同长度、不同集合）是合法的：按长度判会把它说成「完全相同」', () => {
    assert.equal(validateKnob('tools', '[issue_refund]', agent(), 's', menu()), '[issue_refund]');
  });

  it('没有清单时退回只许减 —— 无从判断真假，放行等于允许发明', () => {
    assert.throws(() => validateKnob('tools', 'issue_refund', agent(), 's'), /只许减不许加/);
  });

  it('加了不存在的名字仍然拒（清单在手也挡）', () => {
    assert.throws(
      () => validateKnob('tools', 'draft_report', agent(), 's', menu()),
      /工程里没有技能/,
    );
  });

  it('没声明过 businessTools 时「加」是空操作，仍按老口径拒', () => {
    assert.throws(
      () =>
        validateKnob(
          'businessTools',
          'apply_grant',
          agent({ businessToolsDeclared: false, businessTools: [] }),
          's',
          menu(),
        ),
      /没声明过 businessTools/,
    );
  });
});

describe('四条前置（跑评测之前判，任一条不满足就拒）', () => {
  const ctx = (over: Record<string, unknown> = {}) => ({
    target: 'agent:access',
    asset: agent(),
    baseline: failedWithAccess(),
    repeat: 1,
    expectMenuChange: true as boolean | undefined,
    menu: menu(),
    ...over,
  });

  it('四条都满足 ⇒ 放行', () => {
    assert.equal(knobBlocked({ businessTools: '[lookup_invoice, apply_grant]' }, ctx()), undefined);
  });

  it('① 没写 expect_menu_change ⇒ 拒，理由是这一条', () => {
    assert.match(
      knobBlocked(
        { businessTools: '[lookup_invoice, apply_grant]' },
        ctx({ expectMenuChange: undefined }),
      ) ?? '',
      /expect_menu_change/,
    );
  });

  it('② 基线没有装配签名 ⇒ 拒（跑完也无从确认菜单变了）', () => {
    assert.match(
      knobBlocked(
        { businessTools: '[lookup_invoice, apply_grant]' },
        ctx({
          baseline: report([row({ name: 'b02', passed: false, subagents: ['access'] })], {
            assemblyHashes: [],
          }),
        }),
      ) ?? '',
      /装配签名/,
    );
  });

  it('③ 名字不在清单里 ⇒ 拒，并说是哪一条', () => {
    assert.match(
      knobBlocked({ businessTools: '[lookup_invoice, refund_now]' }, ctx()) ?? '',
      /工具桩 "refund_now"/,
    );
  });

  it('④ 资产本轮没在**失败**用例里走过 ⇒ 拒（加了也测不出效果）', () => {
    const why =
      knobBlocked(
        { businessTools: '[lookup_invoice, apply_grant]' },
        // 它只在通过的用例里出现过 —— 装备当时已经够用
        ctx({ baseline: report([row({ name: 'b01', passed: true, subagents: ['access'] })]) }),
      ) ?? '';
    assert.match(why, /失败/);
    assert.match(why, /access/);
  });

  it('没给清单（调用方不知道工程里有什么）⇒ 加能力一律拒', () => {
    assert.match(
      knobBlocked({ businessTools: '[lookup_invoice, apply_grant]' }, ctx({ menu: undefined })) ??
        '',
      /不知道工程里有哪些能力/,
    );
  });

  it('只减不加时不看证据：一个本轮没走过的资产也能被减', () => {
    assert.equal(
      knobBlocked(
        { businessTools: '[lookup_invoice]' },
        ctx({ asset: agent({ businessTools: ['lookup_invoice', 'apply_grant'] }) }),
      ),
      undefined,
    );
  });

  it('加了又减了（净变化为零）⇒ 「没有实际变化」，不是「四条前置」', () => {
    assert.match(knobBlocked({ tools: '[lookup_order]' }, ctx()) ?? '', /没有实际变化/);
  });
});

describe('条件三不是空话：加一项真的会换装配签名', () => {
  it('给子 agent 加一个桩 ⇒ 装配签名变（否则 knobUnconfirmed 会永远判「没变」）', () => {
    const set = assets();
    const before = assemblyMenu(set, set.agents[0] as AgentAsset);
    const withGrant = assets({
      agents: [
        agent({ name: 'main', subagents: ['access'] }),
        agent({ businessTools: ['lookup_invoice', 'apply_grant'] }),
      ],
    });
    const after = assemblyMenu(withGrant, withGrant.agents[0] as AgentAsset);
    assert.notEqual(after.hash, before.hash);
    assert.notEqual(after.size, before.size);
  });
});

describe('回滚把加的那一项摘干净', () => {
  it('采纳时新加的名字，回滚后不存在', () => {
    const before = agent();
    const after = { ...before, businessTools: ['lookup_invoice', 'apply_grant'] };
    const reverted = revertAsset(
      after,
      { businessTools: '[lookup_invoice, apply_grant]' },
      { businessTools: '[lookup_invoice]' },
    );
    assert.deepEqual(reverted.businessTools, ['lookup_invoice']);
    assert.equal(reverted.businessToolsDeclared, true);
  });

  it('原来根本没声明 businessTools ⇒ 回滚回「未声明」（= 全部），不是空清单', () => {
    const after = { ...agent(), businessToolsDeclared: true, businessTools: ['apply_grant'] };
    const reverted = revertAsset(after, { businessTools: '[apply_grant]' }, {});
    assert.equal(reverted.businessToolsDeclared, false);
    assert.deepEqual(reverted.businessTools, []);
  });
});

describe('辅助判据', () => {
  it('sameNameSet 不看顺序、不看重复', () => {
    assert.equal(sameNameSet(['a', 'b'], ['b', 'a']), true);
    assert.equal(sameNameSet(['a', 'b'], ['a', 'b', 'c']), false);
  });

  it('evidenceProblem 对 skill 看 skills、对 agent 看 routedTo / subagents', () => {
    const baseline = report([
      row({ name: 'x', passed: false, skills: ['lookup_order'], routedTo: 'main' }),
    ]);
    assert.equal(evidenceProblem(skill(), baseline), undefined);
    assert.equal(evidenceProblem(agent({ name: 'main' }), baseline), undefined);
    assert.match(evidenceProblem(agent({ name: 'access' }), baseline) ?? '', /失败/);
  });

  it('addBlocked 在没给清单时也说清是缺清单，而不是怪名字', () => {
    assert.match(
      addBlocked('tools', ['issue_refund'], {
        asset: agent(),
        baseline: failedWithAccess(),
        menu: undefined,
      }) ?? '',
      /menuOf/,
    );
  });
});

describe('提案提示词知道「还能加什么」', () => {
  const hintOf = (key: string, menuArg?: CapabilityMenu): string =>
    settingFacts(agent(), 2, menuArg).find((f) => f.key === key)?.hint ?? '';

  it('给出工程里已存在、当前没挂的名字（退役的不算）', () => {
    const h = hintOf('tools', menu());
    assert.match(h, /还能加/);
    assert.match(h, /issue_refund/);
    assert.doesNotMatch(h, /legacy/, '退役技能不能出现在「可加」清单里');
  });

  it('不给清单就不出现这一句 —— 宁可不提，也不给一份猜出来的清单', () => {
    assert.doesNotMatch(hintOf('tools'), /还能加/);
  });

  it('未声明 = 全部可用 ⇒ 明确说「没有可加的」，免得它白写一条空操作提案', () => {
    const facts = settingFacts(
      agent({ businessToolsDeclared: false, businessTools: [] }),
      2,
      menu(),
    );
    assert.match(facts.find((f) => f.key === 'businessTools')?.hint ?? '', /没有可加/);
  });
});
