import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scriptedClient } from '@migor/agentia';
import { discoverAssets } from '../../src/assets/discover.ts';
import { discoverStubs, interpolate } from '../../src/assets/tool-stub.ts';
import { loadConfig } from '../../src/config/index.ts';
import { loadEvalCases } from '../../src/evals/case/load.ts';
import { runSuite } from '../../src/evals/run/run.ts';
import { createRunner } from '../../src/run/runner.ts';
import { buildStubTools } from '../../src/run/stub/stub-tool.ts';
import { StubWorld } from '../../src/run/stub/stub-world.ts';

/**
 * 工具桩 —— 业务 agent 能被真正验收的那一层。
 *
 * 要钉住的核心不是「桩能返回字符串」，而是**断言读的是世界而不是模型的自述**：
 * 一条「已退款」的回答加上一次带着正确 orderId 的调用，在只看文本与调用序列时是
 * 满分；只有 `expect_effects` 能把「订单其实没退」抓出来。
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

function toolUse(name: string, input: unknown) {
  return {
    id: 'm',
    model: 'claude-opus-5',
    stop_reason: 'tool_use',
    usage: USAGE,
    content: [{ type: 'tool_use', id: `tu_${name}`, name, input }],
  };
}

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-stub-'));
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text, 'utf8');
  }
  return root;
}

const REFUND_STUB = JSON.stringify({
  description: '对指定订单发起退款，返回订单的当前状态',
  input: { orderId: 'string', amount: 'number' },
  returns: '退款已受理：订单 {{args.orderId}} 当前 {{orders.{{args.orderId}}.status}}',
  effects: [{ set: 'orders.{{args.orderId}}.status', to: 'refunded' }],
});

describe('工具桩 —— 加载期校验', () => {
  it('简写 input 自动补成 object schema，且缺省全部必填', () => {
    const root = project({ 'tools/refund_order.json': REFUND_STUB });
    const stubs = discoverStubs(join(root, 'tools'));
    assert.equal(stubs.length, 1);
    const s = stubs[0];
    assert.equal(s?.name, 'refund_order');
    assert.deepEqual(s?.inputSchema?.required, ['orderId', 'amount']);
    assert.equal(s?.inputSchema?.additionalProperties, false);
    assert.deepEqual(s?.inputSchema?.properties?.orderId, { type: 'string' });
  });

  const bad: readonly [string, string, RegExp][] = [
    ['未知字段', JSON.stringify({ description: 'd', returns: 'r', effect: [] }), /不认识的字段/],
    ['缺 description', JSON.stringify({ returns: 'r' }), /缺 description/],
    ['缺 returns', JSON.stringify({ description: 'd' }), /缺 returns/],
    [
      'required 引用不存在的键',
      JSON.stringify({ description: 'd', returns: 'r', input: { a: 'string' }, required: ['b'] }),
      /不在 input 里/,
    ],
    [
      '写了 required 却没写 input',
      JSON.stringify({ description: 'd', returns: 'r', required: [] }),
      /没写 input/,
    ],
    [
      'effects 缺 to',
      JSON.stringify({ description: 'd', returns: 'r', effects: [{ set: 'a.b' }] }),
      /set 与 to/,
    ],
  ];
  for (const [label, body, pattern] of bad) {
    it(`拒绝：${label}`, () => {
      const root = project({ 'tools/x.json': body });
      assert.throws(
        () => discoverStubs(join(root, 'tools')),
        (e: unknown) => {
          assert.equal((e as { code?: string }).code, 'asset.invalid');
          assert.match((e as Error).message, pattern);
          return true;
        },
      );
    });
  }

  it('桩名与技能重名 ⇒ 拒绝（模型会在两个同名工具间随机选）', () => {
    const root = project({
      'agents/main.md': '---\ndescription: 主 agent\n---\n你是执行者。\n',
      'skills/refund_order/SKILL.md': '---\nname: refund_order\ndescription: 一个技能\n---\n正文\n',
      'tools/refund_order.json': REFUND_STUB,
    });
    const config = loadConfig(root);
    assert.throws(
      () =>
        discoverAssets({
          skills: config.skillsDir,
          agents: config.agentsDir,
          tools: config.toolsDir,
        }),
      /工具名重名/,
    );
  });
});

describe('工具桩 —— 世界与插值', () => {
  it('seed 写进去之后 get 得到字面量（数字就是数字）', () => {
    const world = new StubWorld();
    world.reset([
      { path: 'orders.42.status', value: 'pending' },
      { path: 'stock.sku1', value: 5 },
    ]);
    assert.equal(world.get('orders.42.status'), 'pending');
    assert.equal(world.get('stock.sku1'), 5);
    assert.equal(world.get('nope.here'), undefined);
  });

  it('reset 清空上一次的残留（跨用例不串味）', () => {
    const world = new StubWorld();
    world.reset([{ path: 'a.b', value: 1 }]);
    world.reset([{ path: 'c.d', value: 2 }]);
    assert.equal(world.get('a.b'), undefined);
    assert.equal(world.get('c.d'), 2);
  });

  it('路径冲突时报错，而不是静默覆盖', () => {
    const world = new StubWorld();
    world.reset([{ path: 'orders', value: 'oops' }]);
    assert.throws(() => world.set('orders.42.status', 'refunded'), /世界状态冲突/);
  });

  it('模板先替换 args 再查 world —— 路径里嵌参数也成立', () => {
    const world = new StubWorld();
    world.reset([{ path: 'orders.42.status', value: 'pending' }]);
    const got = interpolate(
      '订单 {{args.orderId}} 当前 {{orders.{{args.orderId}}.status}}',
      { orderId: '42' },
      world,
      't',
    );
    assert.equal(got, '订单 42 当前 pending');
  });

  it('world 缺键时抛错（返回空串会让模型自己编一个状态）', () => {
    const world = new StubWorld();
    assert.throws(() => interpolate('{{orders.9.status}}', {}, world, 't'), /不存在的 orders\.9/);
  });

  it('实参里缺参数名时抛错', () => {
    const world = new StubWorld();
    assert.throws(() => interpolate('{{args.x}}', {}, world, 't'), /实参里没有/);
  });
});

describe('工具桩 —— 端到端：断言读世界，不读模型的自述', () => {
  function evalProject(header: string): string {
    return project({
      '.env': 'ANTHROPIC_API_KEY=sk-fake\n',
      'agents/main.md': '---\ndescription: 客服 agent\n---\n你处理退款。\n',
      'tools/refund_order.json': REFUND_STUB,
      'evals/refund.md': `---\nname: refund\n${header}\n---\n把订单 42 退掉\n`,
    });
  }

  function assetsOf(root: string) {
    const config = loadConfig(root);
    return {
      config,
      assets: discoverAssets({
        skills: config.skillsDir,
        agents: config.agentsDir,
        tools: config.toolsDir,
      }),
    };
  }

  it('模型调了桩、世界确实变了 ⇒ 通过', async () => {
    const root = evalProject(
      'seed: orders.42.status=paid\nexpect_effects: orders.42.status=refunded\nexpect_contains: 已受理',
    );
    const { config, assets } = assetsOf(root);
    const client = scriptedClient([
      toolUse('refund_order', { orderId: '42', amount: 99 }),
      endTurn('退款已受理'),
    ]);
    const report = await runSuite({ config, assets, client });
    assert.deepEqual(
      report.cases[0]?.failures,
      [],
      `应通过，实际失败：${report.cases[0]?.failures.join('；')}`,
    );
    assert.equal(report.passed, 1);
  });

  it('模型只说了「已退款」但没调工具 ⇒ 世界没变 ⇒ 失败', async () => {
    const root = evalProject(
      'seed: orders.42.status=paid\nexpect_effects: orders.42.status=refunded',
    );
    const { config, assets } = assetsOf(root);
    // 这正是文本断言抓不到的那类失败：回答说"已退款"，实际什么都没做
    const client = scriptedClient([endTurn('已退款，请放心')]);
    const report = await runSuite({ config, assets, client });
    const c = report.cases[0];
    assert.equal(c?.passed, false);
    assert.match(
      c?.failures.join(' ') ?? '',
      /外部状态 "orders\.42\.status" 是 "paid"，期望 "refunded"/,
    );
  });

  it('桩的返回值能读到 seed 的前置状态（多步流程的依据）', async () => {
    const root = evalProject(
      'seed: orders.42.status=paid\nexpect_effects: orders.42.status=refunded',
    );
    const { config, assets } = assetsOf(root);
    const runner = createRunner(config, assets, undefined, false);
    const client = scriptedClient([
      toolUse('refund_order', { orderId: '42', amount: 1 }),
      endTurn('好'),
    ]);
    const out = await runner.run('退掉订单 42', {
      client,
      worldSeed: [{ path: 'orders.42.status', value: 'paid' }],
    });
    assert.equal(out.ok, true);
    // 桩先写副作用、再算返回值 ⇒ 模型看到的是退款后的状态，不是退款前的。
    assert.match(out.text, /好/);
    // 世界恒带 `clock.now`（固定起点）—— 时间是世界的一部分，不是特殊通道
    assert.deepEqual(runner.snapshotWorld(), {
      clock: { now: '2026-01-01T00:00:00.000Z' },
      orders: { '42': { status: 'refunded' } },
    });
  });

  it('没有工具桩却写了 expect_effects ⇒ 加载期就拒绝，不跑成一片红', async () => {
    const root = project({
      '.env': 'ANTHROPIC_API_KEY=sk-fake\n',
      'agents/main.md': '---\ndescription: 主 agent\n---\n你是执行者。\n',
      'evals/x.md': '---\nname: x\nexpect_effects: a.b=1\n---\n做点事\n',
    });
    const config = loadConfig(root);
    const assets = discoverAssets({
      skills: config.skillsDir,
      agents: config.agentsDir,
      tools: config.toolsDir,
    });
    await assert.rejects(
      () => runSuite({ config, assets, client: scriptedClient([endTurn('x')]) }),
      /没有工具桩/,
    );
  });

  it('远程模式（外部 runner）下 effects 验不了 ⇒ 同样在跑之前拒绝', async () => {
    const root = evalProject('expect_effects: orders.42.status=refunded');
    const { config, assets } = assetsOf(root);
    const remote = {
      agent: { name: 'main', version: 1 },
      model: 'remote',
      run: async () => {
        throw new Error('不该被调用');
      },
    };
    await assert.rejects(() => runSuite({ config, assets, runner: remote }), /远程服务上/);
  });
});

describe('工具桩 —— 进资产指纹', () => {
  it('改桩的返回值 ⇒ 指纹变（否则「换了个退回码」会被读成模型退步）', () => {
    const a = project({ 'tools/x.json': REFUND_STUB });
    const b = project({
      'tools/x.json': JSON.stringify({ ...JSON.parse(REFUND_STUB), returns: '换了一种说法' }),
    });
    const fp = (root: string): string =>
      discoverAssets({
        skills: join(root, 's'),
        agents: join(root, 'a'),
        tools: join(root, 'tools'),
      }).fingerprint;
    assert.notEqual(fp(a), fp(b));
  });

  it('只改桩的文件名（JSON 里显式写了同名） ⇒ 指纹不变', () => {
    // name 缺省取自文件名，所以「改名」在没写 name 时**就是**改工具名 —— 那种情况下
    // 指纹该变。这条要钉的是「路径本身不进指纹」：显式写 name 再换文件位置
    const body = JSON.stringify({ ...JSON.parse(REFUND_STUB), name: 'refund_order' });
    const a = project({ 'tools/refund_order.json': body });
    const b = project({ 'tools/01-refund.json': body });
    const fp = (root: string): string =>
      discoverAssets({
        skills: join(root, 's'),
        agents: join(root, 'a'),
        tools: join(root, 'tools'),
      }).fingerprint;
    assert.equal(fp(a), fp(b));
  });
});

describe('用例侧 —— seed 与 effects 的解析', () => {
  it('seed / expect_effects 读成 path=value，值按字面量解析', () => {
    const root = project({
      'evals/c.md':
        '---\nname: c\nexpect_effects: [orders.1.status=refunded, stock=0]\nseed: orders.1.status=paid\nexpect_contains: 好\n---\n做\n',
    });
    const c = loadEvalCases(join(root, 'evals'))[0];
    assert.deepEqual(c?.seed, [{ path: 'orders.1.status', value: 'paid' }]);
    assert.deepEqual(c?.expect.effects, [
      { path: 'orders.1.status', value: 'refunded' },
      { path: 'stock', value: 0 },
    ]);
  });

  it('多条赋值忘了写方括号 ⇒ 拒绝（否则只有第一条生效，而人以为写了两条）', () => {
    const root = project({
      'evals/c.md':
        '---\nname: c\nseed: orders.1.status=paid, stock=5\nexpect_contains: 好\n---\n做\n',
    });
    assert.throws(
      () => loadEvalCases(join(root, 'evals')),
      (e: unknown) => {
        assert.equal((e as { code?: string }).code, 'eval.invalid');
        assert.match((e as Error).message, /方括号/);
        return true;
      },
    );
  });

  it('格式不对（少了等号）⇒ eval.invalid', () => {
    const root = project({
      'evals/c.md': '---\nname: c\nseed: orders.status\nexpect_contains: 好\n---\n做\n',
    });
    assert.throws(
      () => loadEvalCases(join(root, 'evals')),
      (e: unknown) => (e as { code?: string }).code === 'eval.invalid',
    );
  });
});

describe('工具桩 —— 查不到是业务答案，不是系统故障', () => {
  const LOOKUP = JSON.stringify({
    description: '按发票号查金额',
    input: { invoiceId: 'string' },
    returns: '发票 {{args.invoiceId}} 金额 {{inv.{{args.invoiceId}}.amount}}',
    not_found: '没有找到发票 {{args.invoiceId}}（请确认票号）',
    normalize: { invoiceId: ['trim', 'upper'] },
  });

  function toolFor(body: string, seed: { path: string; value: unknown }[] = []) {
    const root = project({ 'tools/x.json': body });
    const world = new StubWorld();
    world.reset(seed as never);
    const tool = buildStubTools(discoverStubs(join(root, 'tools')), world)[0];
    assert.ok(tool, '桩没读出来');
    return { tool, world };
  }

  const SEED = [{ path: 'inv.INV-1001.amount', value: 12800 }];

  it('世界里查得到 ⇒ 照常渲染模板', async () => {
    const { tool } = toolFor(LOOKUP, SEED);
    assert.equal(await tool.run({ invoiceId: 'INV-1001' }), '发票 INV-1001 金额 12800');
  });

  it('世界里有这个参数、但没有这个票号 ⇒ 回 not_found 的话术（不抛）', async () => {
    const { tool } = toolFor(LOOKUP, SEED);
    assert.equal(await tool.run({ invoiceId: 'INV-9999' }), '没有找到发票 INV-9999（请确认票号）');
  });

  it('没声明 not_found ⇒ 保持严格：抛错（默认不放宽）', async () => {
    // 无副作用、returns 直接读世界：世界没有 ⇒ 没人兜底，必须抛
    const strict = JSON.stringify({
      description: 'd',
      input: { id: 'string' },
      returns: '当前 {{orders.{{args.id}}.status}}',
    });
    const { tool } = toolFor(strict);
    await assert.rejects(async () => tool.run({ id: '42' }), /不存在的 orders\.42/);
  });

  it('降级发生在写世界之前：查不到时一个副作用都不落', async () => {
    const body = JSON.stringify({
      description: 'd',
      input: { id: 'string' },
      returns: '{{a.{{args.id}}.x}}',
      effects: [{ set: 'b.{{args.id}}.y', to: 'z' }],
      not_found: '没有 {{args.id}}',
    });
    const { tool, world } = toolFor(body);
    assert.equal(await tool.run({ id: '9' }), '没有 9');
    assert.equal(world.get('b.9.y'), undefined, '降级之后不该留下写了一半的世界');
  });

  it('normalize 让「大小写 + 空格」与真实工具一致（真实桩会 trim/upper 再查库）', async () => {
    const { tool } = toolFor(LOOKUP, SEED);
    assert.equal(await tool.run({ invoiceId: ' inv-1001 ' }), '发票 INV-1001 金额 12800');
  });

  it('缺实参不是「查不到」：照样抛（否则模型漏传参数永远测不出来）', async () => {
    const { tool } = toolFor(LOOKUP, SEED);
    await assert.rejects(async () => tool.run({}), /实参里没有/);
  });

  const bad: readonly [string, string, RegExp][] = [
    [
      'not_found 里引用了世界（降级自己会失败）',
      JSON.stringify({ description: 'd', returns: 'r', not_found: '{{a.b}}' }),
      /只能引用/,
    ],
    [
      'normalize 的键不在 input 里（规则永不生效）',
      JSON.stringify({
        description: 'd',
        returns: 'r',
        input: { a: 'string' },
        normalize: { b: 'trim' },
      }),
      /不在 input 里/,
    ],
    [
      'normalize 用了不认识的操作',
      JSON.stringify({
        description: 'd',
        returns: 'r',
        input: { a: 'string' },
        normalize: { a: 'slug' },
      }),
      /不认识/,
    ],
    [
      'approval 写成 true（不会挂起，但人以为测到了）',
      JSON.stringify({ description: 'd', returns: 'r', approval: true }),
      /只能写 "required"/,
    ],
  ];
  for (const [label, body, pattern] of bad) {
    it(`拒绝：${label}`, () => {
      const root = project({ 'tools/x.json': body });
      assert.throws(
        () => discoverStubs(join(root, 'tools')),
        (e: unknown) => {
          assert.equal((e as { code?: string }).code, 'asset.invalid');
          assert.match((e as Error).message, pattern);
          return true;
        },
      );
    });
  }
});

describe('工具桩 —— 审批挂起（suspended 的第一个生产者）', () => {
  const APPROVAL = JSON.stringify({
    description: '对发票发起退款（不可逆，走人工审批）',
    input: { invoiceId: 'string' },
    returns: '退款申请已提交',
    approval: 'required',
    effects: [{ set: 'refunds.{{args.invoiceId}}.status', to: 'pending' }],
  });

  it('approval: required ⇒ 透传给引擎（它才是挂起的执行者）', () => {
    const root = project({ 'tools/issue_refund.json': APPROVAL });
    const world = new StubWorld();
    world.reset([]);
    const tool = buildStubTools(discoverStubs(join(root, 'tools')), world)[0];
    assert.equal(tool?.approval, 'required');
  });

  it('没声明 ⇒ 不带 approval 字段（不会莫名挂起）', () => {
    const root = project({ 'tools/refund_order.json': REFUND_STUB });
    const world = new StubWorld();
    world.reset([]);
    const tool = buildStubTools(discoverStubs(join(root, 'tools')), world)[0];
    assert.equal(tool?.approval, undefined);
  });
});

describe('工具桩 —— 新字段进指纹', () => {
  const base = {
    description: 'd',
    input: { id: 'string' },
    returns: 'r',
  };
  const variants: readonly [string, Record<string, unknown>][] = [
    ['not_found', { ...base, not_found: '没有' }],
    ['normalize', { ...base, normalize: { id: 'trim' } }],
    ['approval', { ...base, approval: 'required' }],
  ];
  it('什么改动都会让指纹变（否则「换了降级话术」会被读成模型退步）', () => {
    const plain = discoverStubsFrom(base).fingerprint;
    for (const [label, body] of variants) {
      assert.notEqual(discoverStubsFrom(body).fingerprint, plain, `${label} 没进指纹`);
    }
  });

  function discoverStubsFrom(body: Record<string, unknown>) {
    const root = project({ 'tools/x.json': JSON.stringify(body) });
    const s = discoverStubs(join(root, 'tools'))[0];
    assert.ok(s);
    return s;
  }
});
