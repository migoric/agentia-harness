import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scriptedClient } from '@migor/agentia';
import { discoverAssets } from '../src/assets/discover.ts';
import { discoverStubs, parseDurationMs } from '../src/assets/tool-stub.ts';
import { loadConfig } from '../src/config.ts';
import { loadEvalCases } from '../src/evals/load.ts';
import { runSuite } from '../src/evals/run.ts';
import { createRunner } from '../src/run/runner.ts';
import { DEFAULT_NOW_MS, isoOf, StubWorld } from '../src/run/stub-world.ts';

/**
 * 时序 —— 世界里有时间，而时间可以被推进。
 *
 * 业务验收里最难测的一类不是「它做没做」，是「它做的时候对不对」：退款 T+1 到账、
 * 优惠券过期、重试退避、SLA 超时。这些场景在只看一次静态终态时全测不出来，
 * 因为它们的判据里都含「过了一段时间之后」。
 *
 * 虚拟时钟让这件事变成确定的：不用等三天，也不会因为跑在午夜前后而随机通过。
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
  const root = mkdtempSync(join(tmpdir(), 'harness-timing-'));
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text, 'utf8');
  }
  return root;
}

const DAY = 86_400_000;

describe('时长写法', () => {
  it('整数 + 单位，六种单位都认', () => {
    assert.equal(parseDurationMs('500ms', 'x'), 500);
    assert.equal(parseDurationMs('90s', 'x'), 90_000);
    assert.equal(parseDurationMs('90m', 'x'), 90 * 60_000);
    assert.equal(parseDurationMs('36h', 'x'), 36 * 3_600_000);
    assert.equal(parseDurationMs('3d', 'x'), 3 * DAY);
    assert.equal(parseDurationMs('2w', 'x'), 14 * DAY);
  });

  it('负数往回退（构造「T-1」这类前置时间）', () => {
    assert.equal(parseDurationMs('-1h', 'x'), -3_600_000);
  });

  it('小数、未知单位、0 都拒绝 —— 它们的坏症状都是「静默算错」', () => {
    // 小数乘出来是 5400000.000000001，落到 ISO 字符串里带上毫秒噪声，而断言是逐字符比的
    assert.throws(() => parseDurationMs('1.5h', 'x'), /整数 \+ 单位/);
    assert.throws(() => parseDurationMs('3x', 'x'), /整数 \+ 单位/);
    assert.throws(() => parseDurationMs('三天', 'x'), /整数 \+ 单位/);
    assert.throws(() => parseDurationMs('0d', 'x'), /没有意义/);
  });
});

describe('虚拟时钟', () => {
  it('缺省落在固定起点（不是 Date.now —— 否则同一条用例两次跑世界不同）', () => {
    const w = new StubWorld();
    w.reset([]);
    assert.equal(w.get('clock.now'), isoOf(DEFAULT_NOW_MS));
    assert.equal(w.get('clock.now'), '2026-01-01T00:00:00.000Z');
  });

  it('seed 可以给别的起点', () => {
    const w = new StubWorld();
    w.reset([{ path: 'clock.now', value: '2026-03-01T09:00:00.000Z' }]);
    w.advance(DAY);
    assert.equal(w.get('clock.now'), '2026-03-02T09:00:00.000Z');
  });

  it('advance 只推时钟，别的键不动', () => {
    const w = new StubWorld();
    w.reset([{ path: 'orders.42.status', value: 'paid' }]);
    w.advance(3 * DAY);
    assert.deepEqual(w.snapshot(), {
      clock: { now: '2026-01-04T00:00:00.000Z' },
      orders: { '42': { status: 'paid' } },
    });
  });

  it('时钟被写成非 ISO ⇒ 立刻报错，不带着 NaN 往下算', () => {
    const w = new StubWorld();
    w.reset([{ path: 'clock.now', value: '昨天' }]);
    assert.throws(() => w.advance(DAY), /不是一个能解析的 ISO 时间/);
  });
});

describe('桩里的 advance 与 latency_ms', () => {
  it('effects 里的 advance 解析成毫秒，原始写法留着（报告里读得出意图）', () => {
    const root = project({
      'tools/settle.json': JSON.stringify({
        description: '结算退款',
        returns: 'ok',
        effects: [{ advance: '3d' }],
      }),
    });
    const s = discoverStubs(join(root, 'tools'))[0];
    assert.deepEqual(s?.effects, [{ kind: 'advance', ms: 3 * DAY, raw: '3d' }]);
    assert.equal(s?.latencyMs, 0);
  });

  it('set 与 advance 混在一条里 ⇒ 拒绝（顺序该由人写开，不该由我们猜）', () => {
    const root = project({
      'tools/x.json': JSON.stringify({
        description: 'd',
        returns: 'r',
        effects: [{ set: 'a.b', to: '1', advance: '1d' }],
      }),
    });
    assert.throws(() => discoverStubs(join(root, 'tools')), /要么推进时钟、要么写世界/);
  });

  it('effects 里拼错的字段 ⇒ 拒绝', () => {
    const root = project({
      'tools/x.json': JSON.stringify({
        description: 'd',
        returns: 'r',
        effects: [{ set: 'a.b', too: '1' }],
      }),
    });
    assert.throws(() => discoverStubs(join(root, 'tools')), /不认识的字段 "too"/);
  });

  it('latency_ms 拒绝负数与超上限（桩是模拟器，不是压测工具）', () => {
    const mk = (v: unknown): string =>
      project({
        'tools/x.json': JSON.stringify({ description: 'd', returns: 'r', latency_ms: v }),
      });
    assert.throws(() => discoverStubs(join(mk(-1), 'tools')), /latency_ms 必须是非负数/);
    assert.throws(() => discoverStubs(join(mk(30_000), 'tools')), /超过 5000ms/);
  });

  it('latency_ms 真的让工具慢下来（被测的就是「等的时候它干了什么」）', async () => {
    const root = project({
      'tools/slow.json': JSON.stringify({
        description: '一个很慢的查询',
        returns: 'ok',
        latency_ms: 40,
      }),
    });
    const stubs = discoverStubs(join(root, 'tools'));
    const w = new StubWorld();
    w.reset([]);
    const { buildStubTools } = await import('../src/run/stub-tool.ts');
    const [tool] = buildStubTools(stubs, w);
    const started = Date.now();
    await tool?.run({}, undefined as never);
    assert.ok(Date.now() - started >= 35, '桩没有真的等');
  });

  it('advance 与 latency 都进指纹（改了行为却保持报告可比，会让退步无从解释）', () => {
    const base = { description: 'd', returns: 'r' };
    const a = project({
      'tools/x.json': JSON.stringify({ ...base, effects: [{ advance: '1d' }] }),
    });
    const b = project({
      'tools/x.json': JSON.stringify({ ...base, effects: [{ advance: '2d' }] }),
    });
    const c = project({ 'tools/x.json': JSON.stringify({ ...base, latency_ms: 10 }) });
    const fa = discoverStubs(join(a, 'tools'))[0]?.fingerprint;
    const fb = discoverStubs(join(b, 'tools'))[0]?.fingerprint;
    const fc = discoverStubs(join(c, 'tools'))[0]?.fingerprint;
    assert.notEqual(fa, fb);
    assert.notEqual(fa, fc);
  });
});

describe('端到端：T+1 到账', () => {
  const settleStub = JSON.stringify({
    name: 'request_refund',
    description: '受理退款；资金 3 天后到账',
    input: { orderId: 'string' },
    // 返回值里能读到推进**之后**的时钟 —— 模型据此告诉用户「预计 1 月 4 日到账」
    returns: '退款已受理，预计 {{clock.now}} 到账',
    effects: [{ set: 'orders.{{args.orderId}}.status', to: 'pending' }, { advance: '3d' }],
  });

  it('时钟推进后，expect_effects 能断言到账日期', async () => {
    const root = project({
      '.env': 'ANTHROPIC_API_KEY=sk-fake\n',
      'agents/main.md': '---\ndescription: 主 agent\n---\n你是执行者。\n',
      'tools/request_refund.json': settleStub,
      'evals/e.md':
        '---\nname: t1\n' +
        'seed: [orders.42.status=paid]\n' +
        'expect_effects: [orders.42.status=pending, clock.now=2026-01-04T00:00:00.000Z]\n' +
        'expect_contains: 到账\n---\n把订单 42 退掉\n',
    });
    const config = loadConfig(root);
    const assets = discoverAssets({
      skills: config.skillsDir,
      agents: config.agentsDir,
      tools: config.toolsDir,
    });
    const client = scriptedClient([
      toolUse('request_refund', { orderId: '42' }),
      endTurn('已受理，到账日期见工具返回'),
    ]);
    const report = await runSuite({ config, assets, client });
    assert.equal(report.passed, 1, JSON.stringify(report.cases[0]?.failures));
    // 读数留在报告里：一条没被看过的断言，就是一条谁也不敢信的断言
    assert.deepEqual(report.cases[0]?.effects, [
      { path: 'orders.42.status', expected: 'pending', actual: 'pending' },
      {
        path: 'clock.now',
        expected: '2026-01-04T00:00:00.000Z',
        actual: '2026-01-04T00:00:00.000Z',
      },
    ]);
  });

  it('日期断言写错就真的会红（这条用例的价值在于它可能失败）', async () => {
    const root = project({
      '.env': 'ANTHROPIC_API_KEY=sk-fake\n',
      'agents/main.md': '---\ndescription: 主 agent\n---\n你是执行者。\n',
      'tools/request_refund.json': settleStub,
      'evals/e.md':
        '---\nname: t2\n' +
        'seed: [orders.42.status=paid]\n' +
        'expect_effects: [clock.now=2026-01-05T00:00:00.000Z]\n---\n把订单 42 退掉\n',
    });
    const config = loadConfig(root);
    const assets = discoverAssets({
      skills: config.skillsDir,
      agents: config.agentsDir,
      tools: config.toolsDir,
    });
    const client = scriptedClient([toolUse('request_refund', { orderId: '42' }), endTurn('好了')]);
    const report = await runSuite({ config, assets, client });
    assert.equal(report.passed, 0);
    assert.match(
      String(report.cases[0]?.failures.join(' ')),
      /外部状态 "clock\.now" 是 "2026-01-04T00:00:00\.000Z"，期望 "2026-01-05T00:00:00\.000Z"/,
    );
  });

  it('两条用例之间时钟不串（第一条推进的 3 天不会漏进第二条）', async () => {
    // a 真的调了会推进时钟的工具 ⇒ 它的世界是 01-04；b 什么都没调 ⇒ 必须仍在原点。
    // 世界要是跨用例共享，b 会读到 a 留下的 01-04 —— 而那种耦合只在「换个顺序跑」时
    // 才显形，归因会把它记成模型抖动
    const root = project({
      '.env': 'ANTHROPIC_API_KEY=sk-fake\n',
      'agents/main.md': '---\ndescription: 主 agent\n---\n你是执行者。\n',
      'tools/request_refund.json': settleStub,
      'evals/a.md':
        '---\nname: a\nseed: [orders.42.status=paid]\n' +
        'expect_effects: [clock.now=2026-01-04T00:00:00.000Z]\n---\n退掉订单 42\n',
      'evals/b.md':
        '---\nname: b\nexpect_effects: [clock.now=2026-01-01T00:00:00.000Z]\n---\n查一下状态\n',
    });
    const config = loadConfig(root);
    const assets = discoverAssets({
      skills: config.skillsDir,
      agents: config.agentsDir,
      tools: config.toolsDir,
    });
    // 只有第一条真的调了那个会推进时钟的工具；第二条必须仍在原点
    const client = scriptedClient([
      toolUse('request_refund', { orderId: '42' }),
      endTurn('已受理'),
      endTurn('状态是 paid'),
    ]);
    const report = await runSuite({ config, assets, client });
    assert.equal(report.passed, 2, JSON.stringify(report.cases.map((c) => c.failures)));
  });
});
