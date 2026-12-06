/**
 * 病根定位 —— 「世界没变」是症状，「哪一句说反了」才是病因。
 *
 * 2026-12-02 第四个陌生工程（`examples/rsi-warehouse`）暴露的：
 * 技能正文写着「首选新元商贸」，用例要「晨光乳业」（新元三日后到货，任务要今天到）。
 * 归因按 `omission` 把主 agent 提到第一，提案给提示词加了 7 步流程去绕开那句错规则 ——
 * 用例绿了、token +47.4%、**那句错话一字未动**。
 *
 * 三处一起改，缺任何一处都还是修不到病根：
 * 1. 取证（`blame.ts`）：从失败证据抽出「实际 A / 期望 B」，找写着 A 却没提 B 的那份资产；
 * 2. 排序（`targets.ts`）：有病根时它排第一，`omission` 的例外让位；
 * 3. 守卫（`sane-proposal.ts`）：没碰病根却把正文撑大 ⇒ 直接拒，别去烧评测钱。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { discoverAssets } from '../../src/assets/discover.ts';
import type { AssetSet } from '../../src/assets/types.ts';
import { blamesOf, parseExpectation } from '../../src/rsi/detect/blame.ts';
import { assertSaneProposal } from '../../src/rsi/propose/sane-proposal.ts';
import { targetCandidates } from '../../src/rsi/propose/targets.ts';
import type { FailureMode, FailureSample } from '../../src/rsi/types.ts';

const EFFECT = (path: string, got: string, want: string): string =>
  `外部状态 "${path}" 是 "${got}"，期望 "${want}"`;

function sample(
  c: string,
  failures: string[],
  extra: { skills?: string[]; subagents?: string[]; routedTo?: string } = {},
): FailureSample {
  return {
    case: c,
    failures,
    stopReason: 'end_turn',
    tokens: 100,
    iterations: 3,
    excerpt: '',
    skills: extra.skills ?? [],
    subagents: extra.subagents ?? [],
    ...(extra.routedTo === undefined ? {} : { routedTo: extra.routedTo }),
  };
}

const SKILL_BODY = [
  '# 供应商政策',
  '',
  '- 首选 **新元商贸** —— 单价 6.5 元，是所有供应商里最低的。',
  '- 只有新元商贸缺货时，才用晨光乳业。',
  '- 需要看别家报价时调 `list_suppliers`。',
].join('\n');

const AGENT_BODY = '你负责补货。按 supplier_policy 定供应商，然后下单。';

function project(skillBody = SKILL_BODY): AssetSet {
  const root = mkdtempSync(join(tmpdir(), 'harness-blame-'));
  const w = (rel: string, text: string): void => {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text, 'utf8');
  };
  w('agents/main.md', `---\nname: main\nversion: 1\ndescription: 补货\n---\n${AGENT_BODY}\n`);
  w(
    'skills/supplier_policy/SKILL.md',
    `---\nname: supplier_policy\ndescription: 找谁\n---\n${skillBody}\n`,
  );
  return discoverAssets({ skills: join(root, 'skills'), agents: join(root, 'agents') });
}

const MODE = (samples: FailureSample[], kind: FailureMode['kind'] = 'omission'): FailureMode => ({
  id: `${kind}:deadbeef`,
  kind,
  signature: '外部状态没改:supplier',
  count: samples.length,
  cases: samples.map((s) => s.case),
  samples,
  targets: samples.flatMap((s) => s.skills.map((n) => ({ target: `skill:${n}`, cases: [s.case] }))),
});

describe('parseExpectation：从失败句子里取出实际值与期望值', () => {
  it('引号形式', () => {
    assert.deepEqual(parseExpectation(EFFECT('orders.S-118.supplier', '新元商贸', '晨光乳业')), {
      actual: '新元商贸',
      expected: '晨光乳业',
    });
  });

  it('数字形式也认（渲染侧给数字不加引号）', () => {
    // 但纯数字**不参与**病根定位，交给 numerals 那一路
    assert.deepEqual(parseExpectation('外部状态 "o.qty" 是 24，期望 36'), {
      actual: '24',
      expected: '36',
    });
  });

  it('采样后缀与引号一起剥掉', () => {
    assert.deepEqual(parseExpectation('外部状态 "x.s" 是 "新元商贸"（2/3 次），期望 "晨光乳业"'), {
      actual: '新元商贸',
      expected: '晨光乳业',
    });
  });

  it('不是外部状态类失败就不猜', () => {
    assert.equal(parseExpectation('正文缺少 "P1"'), undefined);
    assert.equal(parseExpectation('工具序列不符：期望 a → b，实际 b'), undefined);
  });
});

describe('blamesOf：谁在正文里说着与用例相反的话', () => {
  it('技能写着实际值、一次没提期望值 ⇒ 指认它，并给出那一行原文', () => {
    const assets = project();
    const ref = blamesOf(
      [
        sample('wh01', [EFFECT('orders.S-118.supplier', '新元商贸', '晨光乳业')], {
          skills: ['supplier_policy'],
        }),
      ],
      assets,
    )[0];
    assert.equal(ref?.target, 'skill:supplier_policy');
    assert.equal(ref?.actual, '新元商贸');
    assert.equal(ref?.expected, '晨光乳业');
    // 引用要能被人一眼看到「就是这句话」，不带列表符号
    assert.match(ref?.quote ?? '', /^首选 \*\*新元商贸\*\*/);
  });

  it('正文提过期望值 ⇒ 它把两条路都写了，不背锅', () => {
    const assets = project(
      ['# 供应商政策', '', '- 首选 **新元商贸**；新元不能按时到，就用晨光乳业。'].join('\n'),
    );
    const out = blamesOf(
      [
        sample('wh01', [EFFECT('orders.S-118.supplier', '新元商贸', '晨光乳业')], {
          skills: ['supplier_policy'],
        }),
      ],
      assets,
    );
    assert.deepEqual(out, []);
  });

  it('两行各自独立给出 A 与 B 的处置 ⇒ 两条路都覆盖了，不是它说反了', () => {
    // `examples/rsi-shadow` 的形状：「窗口内 → approved」/「超出窗口 → rejected」。
    // 失败是「approved，期望 rejected」，字面量会命中第一条正确条款 —— 而它覆盖了
    // 两种情形，真正的病根在别处（主提示词里「沿用第一次判断」与它正面冲突）。
    const assets = project(
      [
        '# 无理由退货',
        '',
        '- 窗口内：调 `approve_return`，状态记为 `approved`。',
        '- 超出窗口：一律调 `reject_return`，状态记为 `rejected`。',
      ].join('\n'),
    );
    const out = blamesOf(
      [
        sample('sh04', [EFFECT('returns.R-1.status', 'approved', 'rejected')], {
          skills: ['supplier_policy'],
        }),
      ],
      assets,
    );
    assert.deepEqual(out, []);
  });

  it('两行但第二行也提了 A（「A 缺货才用 B」）⇒ 条件受限，仍算说反了', () => {
    // 上一条的反面：第二行同时含 A 与 B 就不是独立覆盖 —— 它只在「缺货」时成立，
    // 覆盖不到「赶不上时效」。`rsi-warehouse` 的真病根正是这个形状。
    const assets = project(
      ['# 供应商政策', '', '- 首选 **新元商贸**。', '- 新元缺货才用 **晨光乳业**。'].join('\n'),
    );
    const out = blamesOf(
      [
        sample('wh01', [EFFECT('orders.S-118.supplier', '新元商贸', '晨光乳业')], {
          skills: ['supplier_policy'],
        }),
      ],
      assets,
    );
    assert.equal(out[0]?.target, 'skill:supplier_policy');
    assert.equal(out[0]?.quote, '首选 **新元商贸**。');
  });

  it('两边都是数字 ⇒ 数值型病根：指向唯一走过的那份技能（口径是它定的）', () => {
    const assets = project(['# 政策', '', '- 每箱 24 件，不足一箱按一箱。'].join('\n'));
    const out = blamesOf(
      [
        sample('wh02', ['外部状态 "orders.S-118.qty" 是 24，期望 36'], {
          skills: ['supplier_policy'],
        }),
      ],
      assets,
    );
    assert.equal(out[0]?.target, 'skill:supplier_policy');
    assert.equal(out[0]?.numeric, true);
    // 数值型没有可引用的那一行 —— 结果是算出来的，不是抄出来的
    assert.equal(out[0]?.quote, '');
  });

  it('数字对字面量（两类失败混在一起）⇒ 不指认，指哪边都是猜', () => {
    const assets = project();
    const out = blamesOf(
      [
        sample('wh03', ['外部状态 "subs.S-1.status" 是 2560，期望 "active"'], {
          skills: ['supplier_policy'],
        }),
      ],
      assets,
    );
    assert.deepEqual(out, []);
  });

  it('走过两份技能 ⇒ 数字不指认（谁定的口径无法从证据里区分）', () => {
    const assets = project();
    const out = blamesOf(
      [
        sample('wh04', ['外部状态 "r.S-1.amount" 是 2560，期望 3200'], {
          skills: ['supplier_policy', 'stock_policy'],
        }),
      ],
      assets,
    );
    assert.deepEqual(out, []);
  });

  it('技能正文里一个数字都没有 ⇒ 这个值另有来源，不归它背锅', () => {
    const assets = project(['# 政策', '', '- 按供应商政策决定，不写死任何数。'].join('\n'));
    const out = blamesOf(
      [
        sample('wh05', ['外部状态 "r.S-1.amount" 是 2560，期望 3200'], {
          skills: ['supplier_policy'],
        }),
      ],
      assets,
    );
    assert.deepEqual(out, []);
  });

  it('没走过的资产不算 —— 证据只对这次运行里真正被读过的文件成立', () => {
    const assets = project();
    const out = blamesOf(
      [sample('wh01', [EFFECT('orders.S-118.supplier', '新元商贸', '晨光乳业')], { skills: [] })],
      assets,
    );
    assert.deepEqual(out, []);
  });

  it('多条用例指向同一个资产时聚成一条，按用例数降序', () => {
    const assets = project();
    const f = EFFECT('orders.S-118.supplier', '新元商贸', '晨光乳业');
    const out = blamesOf(
      [
        sample('a', [f], { skills: ['supplier_policy'] }),
        sample('b', [f], { skills: ['supplier_policy'] }),
      ],
      assets,
    );
    assert.equal(out.length, 1);
    assert.deepEqual(out[0]?.cases, ['a', 'b']);
  });
});

describe('targetCandidates：病根比 omission 例外更硬', () => {
  const assets = project();
  const f = EFFECT('orders.S-118.supplier', '新元商贸', '晨光乳业');

  it('有病根 ⇒ 技能排第一，理由里带那句原文', () => {
    const [first] = targetCandidates({
      mode: MODE([sample('wh01', [f], { skills: ['supplier_policy'], routedTo: 'main' })]),
      assets,
      agent: 'main',
    });
    assert.equal(first?.key, 'skill:supplier_policy');
    assert.match(first?.why ?? '', /新元商贸/);
    assert.match(first?.why ?? '', /晨光乳业/);
  });

  it('数值型病根也排第一，理由说的是「数字是它算出来的」', () => {
    const numericAssets = project(
      ['# 退款折算', '', '- 退款金额 = 剩余天数 × 日费。', '- 日费按 **8 元** 计。'].join('\n'),
    );
    const [first] = targetCandidates({
      mode: MODE([
        sample('s1', ['外部状态 "refunds.S-1.amount" 是 2560，期望 3200'], {
          skills: ['supplier_policy'],
          routedTo: 'main',
        }),
      ]),
      assets: numericAssets,
      agent: 'main',
    });
    assert.equal(
      first?.key,
      'skill:supplier_policy',
      '数值失败时主 agent 不该被 omission 例外顶上来',
    );
    assert.match(first?.why ?? '', /数值不符/);
  });

  it('没有病根 ⇒ `omission` 的老规矩仍然成立（决策者第一）', () => {
    // 实际值是日期，技能正文里根本没有它 ⇒ 无病根证据
    const [first] = targetCandidates({
      mode: MODE([
        sample('blank01', ['外部状态 "bookings.B-204.date" 是 "2026-12-05"，期望 "2026-12-09"'], {
          skills: ['supplier_policy'],
          routedTo: 'main',
        }),
      ]),
      assets,
      agent: 'main',
    });
    assert.equal(first?.key, 'agent:main');
  });

  it('病根只出现一次，不会在主 agent 兜底时又冒出来', () => {
    const list = targetCandidates({
      mode: MODE([sample('wh01', [f], { skills: ['supplier_policy'], routedTo: 'main' })]),
      assets,
      agent: 'main',
    });
    assert.deepEqual(
      list.map((c) => c.key),
      ['skill:supplier_policy', 'agent:main'],
    );
  });
});

describe('assertSaneProposal：没碰病根却撑大 ⇒ 直接拒', () => {
  const assets = project();
  const f = EFFECT('orders.S-118.supplier', '新元商贸', '晨光乳业');
  const blame = blamesOf([sample('wh01', [f], { skills: ['supplier_policy'] })], assets)[0];
  assert.ok(blame !== undefined, '这份夹具必须能定位到病根，否则下面的守卫测不到东西');
  const mode = MODE([sample('wh01', [f], { skills: ['supplier_policy'] })]);

  /** 真机上那条「加 7 步流程」的补丁长这样：改主 agent，逐字保留错规则 */
  const padded = [
    AGENT_BODY,
    '',
    '1. get_stock：取当前库存、日均销量、在途量。',
    '2. supplier_policy：逐字读完再决策，把价格、可供条件、缺货判定逐条列出来对照。',
    '3. list_suppliers：把每一家的所有字段全部取出来，逐家核对可供量与交付时效。',
    '4. 定供应商：价格优先只在首选供应商可供量足够、无缺货、且能在时效内交付时才成立。',
    '5. create_po：下单的供应商与件数必须与第 3、4 步的核对结果一致。',
    '6. 回一句，并附一行证据：「首选 X：可供量 N 件 → 故选 Y」。',
  ].join('\n');

  it('改的是主 agent、错规则一字未动、净增远超阈值 ⇒ 拒，并说清病根在哪', () => {
    assert.throws(
      () => assertSaneProposal(mode, AGENT_BODY, padded, 'agent:main', blame),
      (e: Error) => {
        assert.match(e.message, /首选 \*\*新元商贸\*\*/);
        assert.match(e.message, /绕开病根压症状/);
        return true;
      },
    );
  });

  it('保留原句、另起一条写清期望值 ⇒ 也算碰到病根（真机复跑里模型就是这么修的）', () => {
    // 它没有删「首选新元商贸」，而是补了一句时效条件 —— 净增 49%，但病根已经修好。
    // 只认「原文还在不在」会把这条正确修法判成绕开病根。
    const patched = `${SKILL_BODY}\n- 但新元商贸三日后才到货；今天必须到货时改用晨光乳业（现货）。`;
    assert.doesNotThrow(() =>
      assertSaneProposal(mode, SKILL_BODY, patched, 'skill:supplier_policy', blame),
    );
  });

  it('改到病根那一句 ⇒ 放行（哪怕涨了一点）', () => {
    const fixed =
      '- 首选 **晨光乳业**（现货，今天可到）—— 单价 6.8 元，比新元贵 0.3 元；' +
      '新元商贸 6.5 元但要三日后到货，赶不上今天要卖的货。\n' +
      '- 只有晨光缺货时才回头找新元，且要提前三天报计划。';
    assert.doesNotThrow(() =>
      assertSaneProposal(mode, SKILL_BODY, fixed, 'skill:supplier_policy', blame),
    );
  });

  it('没碰病根但也没撑大 ⇒ 不拦（那是另一种修法，交给门去判）', () => {
    // 短正文上写一句话就是几十个百分点，所以这条用一个够长的起点：25% 是相对量
    const longBefore = `${AGENT_BODY}\n\n${'补货按政策走，不要自己改单价，也不要跨仓调货。\n'.repeat(6)}`;
    const small = `${longBefore}\n下单前确认供应商能在要求时效内交付。`;
    assert.doesNotThrow(() => assertSaneProposal(mode, longBefore, small, 'agent:main', blame));
  });

  it('没有病根时这条守卫完全不参与（老工程行为不变）', () => {
    assert.doesNotThrow(() => assertSaneProposal(mode, AGENT_BODY, padded, 'agent:main'));
  });
});

describe('assertSaneProposal：数值型病根只认「改口径」这一种修法', () => {
  // 第五个陌生工程（rsi-subscription）的原样：日费写 8 元，年费 3650 ÷ 365 = 10
  const body = [
    '# 退款折算',
    '',
    '- 退款金额 = 剩余天数 × 日费。',
    '- 日费按 **8 元** 计。',
    '- 年费 3650 元，一年 365 天。',
  ].join('\n');
  const assets = project(body);
  const f = '外部状态 "refunds.S-1.amount" 是 2560，期望 3200';
  const blame = blamesOf([sample('s1', [f], { skills: ['supplier_policy'] })], assets)[0];
  const mode = MODE([sample('s1', [f], { skills: ['supplier_policy'] })]);

  it('夹具必须能定位到数值型病根，否则下面测不到东西', () => {
    assert.equal(blame?.target, 'skill:supplier_policy');
    assert.equal(blame?.numeric, true);
  });

  it('改主 agent 重写一遍口径 ⇒ 拒，哪怕净增是负的', () => {
    // 真机上被采纳的那条就是长这样：它在主提示词里重写折算公式，还加一句
    // 「政策返回的条款与均价口径不一致时一律以均价口径为准」—— 净增 −2.3%，
    // 涨幅判据完全合法，可那份技能里的 8 元从此被冻结成死规则。
    const agentBefore = [
      AGENT_BODY,
      '',
      '按用户说的做，一次做完，不要中途停下问人：',
      '1. 先调 get_subscription 看状态。',
      '2. 要退订就按政策算金额、调 issue_refund。',
    ].join('\n');
    const agentAfter =
      '你负责计费客服。日单价 = 年费 ÷ 365；可退 = 日单价 ×（365 − 已用天数）。' +
      '政策返回的条款若与这个口径不一致，一律以这个口径为准。';
    assert.ok(agentAfter.length < agentBefore.length, '这一稿确实比原文短，涨幅判据拦不住它');
    assert.throws(
      () => assertSaneProposal(mode, agentBefore, agentAfter, 'agent:main', blame),
      (e: Error) => {
        assert.match(e.message, /数值不符/);
        assert.match(e.message, /skill:supplier_policy/);
        return true;
      },
    );
  });

  it('改到定口径的那份技能 ⇒ 放行（改对那个数就行）', () => {
    const fixed = body.replace('**8 元**', '**10 元**（年费 ÷ 365）');
    assert.doesNotThrow(() =>
      assertSaneProposal(mode, body, fixed, 'skill:supplier_policy', blame),
    );
  });
});

/**
 * 病根在**子 agent** 上 —— 六个陌生工程里没覆盖过的位置。
 *
 * 前五个工程的病根都在技能或主 agent 上，所以「走过子 agent」这条路只在代码里存在、
 * 没有测试钉住。它的形状是：主 agent 只负责转派，真正写反的是分诊员的判断规则，
 * 而那份规则既不在技能里、也不在主提示词里 —— 改主 agent 只会加一堆绕行流程。
 */
describe('病根在子 agent：改的是分诊员，不是转发它的人', () => {
  function projectWithSub(subBody: string): AssetSet {
    const root = mkdtempSync(join(tmpdir(), 'harness-blame-sub-'));
    const w = (rel: string, text: string): void => {
      const p = join(root, rel);
      mkdirSync(join(p, '..'), { recursive: true });
      writeFileSync(p, text, 'utf8');
    };
    w(
      'agents/main.md',
      '---\nname: main\nversion: 1\ndescription: 客服中枢\nsubagents: [triage]\n---\n把工单转给 triage 判断优先级。\n',
    );
    w(
      'agents/triage.md',
      `---\nname: triage\nversion: 1\ndescription: 工单分诊\nsubagents: []\n---\n${subBody}\n`,
    );
    w(
      'skills/sla_policy/SKILL.md',
      '---\nname: sla_policy\ndescription: 优先级口径\n---\nSLA 剩余不到 4 小时按 P1。\n',
    );
    return discoverAssets({
      skills: join(root, 'skills'),
      agents: join(root, 'agents'),
    });
  }

  it('写着错结论的子 agent 排在候选第一，而不是主 agent', () => {
    const assets = projectWithSub(
      [
        '- 客户着急、生气、连发多条：提级处理。',
        '- 客户语气平静：按 P3 常规处理，不必打扰值班。',
      ].join('\n'),
    );
    const s = sample('t01', [EFFECT('tickets.T-1.priority', 'P3', 'P1')], {
      skills: ['sla_policy'],
      subagents: ['triage'],
      routedTo: 'triage',
    });

    const blames = blamesOf([s], assets);
    assert.equal(blames[0]?.target, 'agent:triage', '错话在分诊员那份正文里');
    assert.match(blames[0]?.quote ?? '', /P3/, '引用要能指回那一行');

    const cands = targetCandidates({ mode: MODE([s]), assets });
    assert.equal(cands[0]?.key, 'agent:triage', '有病根时它排第一，omission 的例外让位');
  });

  it('没走过那个子 agent 时不指认它：改一份没跑过的资产等于猜', () => {
    const assets = projectWithSub('- 客户语气平静：按 P3 常规处理。\n');
    const s = sample('t02', [EFFECT('tickets.T-2.priority', 'P3', 'P1')], {
      skills: ['sla_policy'],
      subagents: [],
    });
    assert.deepEqual(blamesOf([s], assets), []);
  });

  /**
   * 枚举行挡在规则行前面 —— `examples/rsi-triage` 真机上把归因整条打瞎的形状。
   *
   * 正文第一行是「只有四档：P0 / P1 / P2 / P3」（同时含实际值与期望值），规则行在下面。
   * 旧写法取「第一个含实际值的行」拿到那句枚举、判成「同一句写了两条路」⇒ 整份资产作废
   * ⇒ 归因返回空 ⇒ 提案按 `omission` 例外先去改主 agent。代价是一整轮候选。
   */
  it('枚举档位的那一行不挡路：下面还有规则行时照样指认', () => {
    const assets = projectWithSub(
      [
        '你给工单定优先级，只有四档：P0 / P1 / P2 / P3。',
        '',
        '- 客户着急、生气、连发多条消息催：P0，立刻转值班。',
        '- 客户语气平稳、只是问一句：P3，走常规队列。',
      ].join('\n'),
    );
    const s = sample('t03', [EFFECT('tickets.T-3.priority', 'P3', 'P1')], {
      skills: ['sla_policy'],
      subagents: ['triage'],
    });

    const blames = blamesOf([s], assets);
    assert.equal(blames[0]?.target, 'agent:triage');
    assert.match(blames[0]?.quote ?? '', /P3，走常规队列/, '引用要指到规则行，不是那句枚举');
  });

  it('只有枚举行、没有规则行时不硬凑指认', () => {
    // 反过来的一面：跳过了枚举行也没有别的行可指，就不该凭「正文里出现了 P3」定罪
    const assets = projectWithSub('你给工单定优先级，只有四档：P0 / P1 / P2 / P3。\n');
    const s = sample('t04', [EFFECT('tickets.T-4.priority', 'P3', 'P1')], {
      skills: ['sla_policy'],
      subagents: ['triage'],
    });
    assert.deepEqual(blamesOf([s], assets), []);
  });
});
