import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { discoverAssets } from '../../src/assets/discover.ts';
import { loadConfig } from '../../src/config/index.ts';
import { runSuite } from '../../src/evals/run/run.ts';
import { createRemoteRunner } from '../../src/run/remote/remote.ts';

/**
 * 远程模式下的副作用验证 —— 契约是 `metadata.world`。
 *
 * 为什么值得单独一套测试：`expect_effects` 是唯一「不看对方说了什么」的判据，而
 * 远程模式下它此前**结构性为空**（拿不到世界 ⇒ 预检直接拒绝）。空着不算错，错的是
 * 它会让「RSI 跑在服务上」时业务验收悄悄退化成口头验收，而报告里看不出来。
 *
 * 三条口径：
 * - 服务**报了**世界 ⇒ 断言照常判（与本地同一套 `check`）；
 * - 服务**没报** ⇒ 那条用例失败（「验不了」不是「验过、通过了」）；
 * - **没有声明** 会报 ⇒ 跑之前就拒绝（病因在配置，别让它跑成一片红）。
 */

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-rworld-'));
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text, 'utf8');
  }
  return root;
}

function fakeFetch(bodies: readonly unknown[]): typeof fetch {
  let i = 0;
  return (async () => {
    const body = bodies[Math.min(i, bodies.length - 1)];
    i += 1;
    return { ok: true, status: 200, text: async () => JSON.stringify(body) } as unknown as Response;
  }) as unknown as typeof fetch;
}

/** 一次 A2A 响应：`metadata` 原样透传，正文固定 */
function a2a(metadata: Record<string, unknown>, text = '已处理'): unknown {
  return {
    result: {
      kind: 'task',
      id: 't1',
      status: { state: 'completed' },
      artifacts: [{ parts: [{ text }] }],
      metadata,
    },
  };
}

const EFFECT_CASE =
  '---\nname: refund\nexpect_effects: orders.42.status=refunded\n---\n把订单 42 退掉\n';

function suite(root: string, runner: ReturnType<typeof createRemoteRunner>) {
  const config = loadConfig(root);
  const assets = discoverAssets({
    skills: config.skillsDir,
    agents: config.agentsDir,
    tools: config.toolsDir,
  });
  return runSuite({ config, assets, runner });
}

describe('远程世界快照', () => {
  it('服务报了 world ⇒ snapshotWorld 原样返回', async () => {
    const runner = createRemoteRunner({
      baseUrl: 'http://svc',
      token: 'k',
      world: true,
      fetchImpl: fakeFetch([a2a({ world: { orders: { '42': { status: 'refunded' } } } })]),
    });
    assert.equal(runner.worldCapability, 'reported');
    await runner.run('退掉订单 42');
    assert.deepEqual(runner.snapshotWorld?.(), { orders: { '42': { status: 'refunded' } } });
  });

  it('服务没报 world ⇒ undefined（不是空对象：空对象会把「没报」读成「没做过」）', async () => {
    const runner = createRemoteRunner({
      baseUrl: 'http://svc',
      token: 'k',
      world: true,
      fetchImpl: fakeFetch([a2a({})]),
    });
    await runner.run('退掉订单 42');
    assert.equal(runner.snapshotWorld?.(), undefined);
  });

  it('没声明 --remote-world ⇒ 能力位是 none（预检据此拒绝）', () => {
    const runner = createRemoteRunner({
      baseUrl: 'http://svc',
      token: 'k',
      fetchImpl: fakeFetch([a2a({ world: {} })]),
    });
    assert.equal(runner.worldCapability, 'none');
  });

  it('多轮：最后一轮没报世界就不继承上一轮（否则终态断言会读到一个过期的世界）', async () => {
    const runner = createRemoteRunner({
      baseUrl: 'http://svc',
      token: 'k',
      world: true,
      fetchImpl: fakeFetch([a2a({ world: { orders: { '42': { status: 'pending' } } } }), a2a({})]),
    });
    await runner.runTurns?.(['退掉 42', '到账了吗']);
    assert.equal(runner.snapshotWorld?.(), undefined);
  });

  it('有 task 时以 task 的 world 为准（意图层那一份可能是 router 的旧状态）', async () => {
    // blocking 直接回终态：没有 dispatch ⇒ 不轮询，但 `supplied` 仍然优先
    const runner = createRemoteRunner({
      baseUrl: 'http://svc',
      token: 'k',
      world: true,
      fetchImpl: fakeFetch([a2a({ world: { orders: { '42': { status: 'pending' } } } })]),
    });
    await runner.run('退掉 42');
    assert.deepEqual(runner.snapshotWorld?.(), { orders: { '42': { status: 'pending' } } });
  });
});

describe('远程副作用断言的三条口径', () => {
  it('没声明 --remote-world ⇒ 跑之前就拒绝，并指名下一步', async () => {
    const root = project({
      '.env': 'ANTHROPIC_API_KEY=sk-fake\n',
      'agents/main.md': '---\ndescription: 主 agent\n---\n你是执行者。\n',
      'evals/refund.md': EFFECT_CASE,
    });
    const runner = createRemoteRunner({
      baseUrl: 'http://svc',
      token: 'k',
      fetchImpl: fakeFetch([a2a({ world: { orders: { '42': { status: 'refunded' } } } })]),
    });
    await assert.rejects(() => suite(root, runner), /--remote-world/);
  });

  it('声明了、服务也报了 ⇒ 与本地同一套判据：通过并留下读数', async () => {
    const root = project({
      'agents/main.md': '---\ndescription: 主 agent\n---\n你是执行者。\n',
      'evals/refund.md': EFFECT_CASE,
    });
    const runner = createRemoteRunner({
      baseUrl: 'http://svc',
      token: 'k',
      world: true,
      fetchImpl: fakeFetch([a2a({ world: { orders: { '42': { status: 'refunded' } } } })]),
    });
    const report = await suite(root, runner);
    assert.equal(report.passed, 1, JSON.stringify(report.cases[0]?.failures));
    assert.deepEqual(report.cases[0]?.effects, [
      { path: 'orders.42.status', expected: 'refunded', actual: 'refunded' },
    ]);
  });

  it('声明了、服务没报 ⇒ 判失败（验不了 ≠ 验过、通过了）', async () => {
    const root = project({
      'agents/main.md': '---\ndescription: 主 agent\n---\n你是执行者。\n',
      'evals/refund.md': EFFECT_CASE,
    });
    const runner = createRemoteRunner({
      baseUrl: 'http://svc',
      token: 'k',
      world: true,
      fetchImpl: fakeFetch([a2a({})]),
    });
    const report = await suite(root, runner);
    assert.equal(report.passed, 0);
    assert.match(String(report.cases[0]?.failures.join(' ')), /没有报回世界快照/);
  });
});
