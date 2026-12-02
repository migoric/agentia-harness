import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { discoverAssets } from '../../src/assets/discover.ts';
import { loadConfig } from '../../src/config/index.ts';
import { runSuite } from '../../src/evals/run/run.ts';
import { createRemoteRunner } from '../../src/run/remote/remote.ts';
import { type A2AMetadata, readingsOf } from '../../src/run/remote/remote-metadata.ts';

/**
 * 远程模式的**工具调用次数**读数。
 *
 * 这一套守的是一个很难被发现的读数错误：远程那份 `trace` 是合成的（只有 traceId 与
 * totalUsage，没有 spans、没有事件），在它上面跑 `runSummary` 恒定得 `toolCalls: 0`。
 * 于是「这一侧算不出来」被印成「一次都没调」—— 而报告里那个数字正是人用来判断
 * 「agent 到底动没动手」的。本地跑同一个用例时它是对的，只有远程会错。
 *
 * 三态照旧：服务报了几次就几次；报了 0 就是 0（真值）；没报就**不显示**这个读数。
 */

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-rtools-'));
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

/** 一次 A2A 响应（blocking 直接给终态 task，不走轮询） */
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

const ONE_CASE = '---\nname: refund\nexpect_contains: 已\n---\n把订单 42 退掉\n';

async function runOne(metadata: Record<string, unknown>, caseMd: string = ONE_CASE) {
  const root = project({
    '.env': 'ANTHROPIC_API_KEY=sk-fake\n',
    'agents/main.md': '---\ndescription: 主 agent\n---\n你是执行者。\n',
    'evals/one.md': caseMd,
  });
  const config = loadConfig(root);
  const assets = discoverAssets({
    skills: config.skillsDir,
    agents: config.agentsDir,
    tools: config.toolsDir,
  });
  const runner = createRemoteRunner({
    baseUrl: 'http://svc',
    token: 'k',
    fetchImpl: fakeFetch([a2a(metadata)]),
  });
  const report = await runSuite({ config, assets, runner });
  return report.cases[0];
}

describe('远程工具调用次数', () => {
  it('服务报了次数 ⇒ 用它，而不是从合成 trace 数出来的 0', async () => {
    const c = await runOne({ toolCallCount: 3 });
    assert.equal(c?.toolCalls, 3);
    // 合成的 trace 里一个 span 都没有：若走 runSummary，这里会是 0
    assert.equal(c?.traceId, 't1');
  });

  it('服务报了 0 ⇒ 就是 0（真值：跑了，但一次都没调）', async () => {
    const c = await runOne({ toolCallCount: 0 });
    assert.equal(c?.toolCalls, 0);
  });

  it('服务没报 ⇒ 字段缺席，不写 0（「不知道」不能长得像「没调」）', async () => {
    const c = await runOne({});
    assert.equal(c?.toolCalls, undefined);
    assert.equal('toolCalls' in (c ?? {}), false);
  });

  it('能力数组与次数并存：数组给归因，次数给「有没有动手」', async () => {
    const c = await runOne({
      toolCalls: [{ name: 'researcher', calls: 1, errors: 0, subagent: true }],
      toolCallCount: 4,
    });
    assert.equal(c?.toolCalls, 4);
    assert.deepEqual(c?.subagents, ['researcher']);
  });
});

describe('readingsOf 取哪一份', () => {
  it('有 task 时以 task 的 toolCallCount 为准', () => {
    const md: A2AMetadata = { toolCallCount: 1 };
    const supplied: A2AMetadata = { toolCallCount: 5 };
    assert.equal(readingsOf(md, supplied).toolCallCount, 5);
  });

  it('task 没报就退回消息里那份（直连模式下消息就是任务本体）', () => {
    assert.equal(readingsOf({ toolCallCount: 2 }, {}).toolCallCount, 2);
  });

  it('两边都没有 ⇒ undefined', () => {
    assert.equal(readingsOf({}, undefined).toolCallCount, undefined);
  });
});

/**
 * 远程模式的**工具明细**（名字 + 入参）。
 *
 * 与上面那组「次数」不是一回事：次数答得了「动没动手」，答不了「该改哪个工具、
 * 参数对不对」。而后者才是 `expect_tools` / `expect_tool_args` 要判的东西 ——
 * 在远程模式下它们此前一律判「（无调用）」，因为合成 trace 上没有事件可扫。
 *
 * 三态比次数更严格一格：加了 `expect_tools` 却**没收到明细**时，失败原因是
 * 「验不了」而不是「没调」—— 前者让人去升服务端，后者让人去查 agent。
 */
describe('远程工具明细（名字 + 入参）', () => {
  const withTools =
    '---\nname: refund\nexpect_tools: [issue_refund]\nexpect_tool_args: [issue_refund:INV-1001]\n---\n把 INV-1001 退掉\n';

  it('服务报了明细 ⇒ 序列与入参都判得动', async () => {
    const c = await runOne(
      {
        toolInvocations: [
          { tool: 'lookup_invoice', input: '{"invoiceId":"INV-1001"}' },
          { tool: 'issue_refund', input: '{"invoiceId":"INV-1001","amount":12800}' },
        ],
      },
      withTools,
    );
    assert.deepEqual(c?.failures, []);
    assert.equal(c?.passed, true);
  });

  it('入参不符 ⇒ 失败，且说的是缺什么（不是「无调用」）', async () => {
    const c = await runOne(
      { toolInvocations: [{ tool: 'issue_refund', input: '{"invoiceId":"INV-9999"}' }] },
      withTools,
    );
    assert.equal(c?.passed, false);
    assert.match(c?.failures.join(' '), /入参里没有 "INV-1001"/);
  });

  it('服务没报明细 ⇒ 说「验不了」，不说「没调」', async () => {
    const c = await runOne({}, withTools);
    assert.equal(c?.passed, false);
    assert.match(c?.failures.join(' '), /无法验证：远端没报 toolInvocations/);
    assert.doesNotMatch(c?.failures.join(' '), /无调用/);
  });

  it('报了空数组 ⇒ 那是真值「一次都没调」，与「没报」分开', async () => {
    const c = await runOne({ toolInvocations: [] }, withTools);
    assert.equal(c?.passed, false);
    assert.match(c?.failures.join(' '), /实际 （无调用）/);
  });

  it('明细按服务端给的顺序保留（子序列断言靠它）', async () => {
    const c = await runOne(
      {
        toolInvocations: [
          { tool: 'a', input: '' },
          { tool: 'b', input: '' },
          { tool: 'c', input: '' },
        ],
      },
      '---\nname: seq\nexpect_tools: [a, c]\n---\n做点什么\n',
    );
    assert.deepEqual(c?.failures, []);
  });
});

describe('readingsOf 认 toolInvocations', () => {
  it('有 task 时以 task 的明细为准', () => {
    const md: A2AMetadata = { toolInvocations: [{ tool: 'router', input: '' }] };
    const supplied: A2AMetadata = { toolInvocations: [{ tool: 'tool_a', input: '{}' }] };
    assert.deepEqual(readingsOf(md, supplied).invocations, [
      { tool: 'tool_a', input: '{}', at: 0 },
    ]);
  });

  it('两边都没有 ⇒ undefined（不是空数组）', () => {
    assert.equal(readingsOf({}, undefined).invocations, undefined);
  });
});

/**
 * 多轮：工具读数必须**跨轮合并**。
 *
 * `runTurns` 此前只合并 trace / skills，`invocations` 留在各轮里没交出去 —— 断言于是
 * 退回扫合并后的合成 trace，恒空，于是「第 1 轮查了、第 2 轮退了」被印成「一次都没调」。
 * 多轮用例里最想抓的恰是「第 1 轮不许动手」：只断言总次数为 1 时，两次都调也叫 1 次以上，
 * 看不出时机对不对。`at` 也必须按整段会话重排，否则两轮各自从 0 起，拼接后是 0,1,0,1。
 */
describe('远程多轮的工具读数', () => {
  const TWO_TURNS =
    '---\nname: two\nexpect_tools: [lookup_invoice, issue_refund]\n' +
    'expect_tool_counts: [issue_refund:1]\n---\n把 INV-1001 退掉\n<!-- turn -->\n退 3000，客户投诉\n';

  async function runTurns(bodies: readonly unknown[]) {
    const root = project({
      '.env': 'ANTHROPIC_API_KEY=sk-fake\n',
      'agents/main.md': '---\ndescription: 主 agent\n---\n你是执行者。\n',
      'evals/two.md': TWO_TURNS,
    });
    const config = loadConfig(root);
    const assets = discoverAssets({
      skills: config.skillsDir,
      agents: config.agentsDir,
      tools: config.toolsDir,
    });
    const runner = createRemoteRunner({
      baseUrl: 'http://svc',
      token: 'k',
      fetchImpl: fakeFetch(bodies),
    });
    return (await runSuite({ config, assets, runner })).cases[0];
  }

  it('两轮各报一份 ⇒ 合并后序列与次数都判得动', async () => {
    const c = await runTurns([
      a2a({
        toolCallCount: 1,
        toolInvocations: [{ tool: 'lookup_invoice', input: '{"invoiceId":"INV-1001"}' }],
      }),
      a2a(
        {
          toolCallCount: 1,
          toolInvocations: [{ tool: 'issue_refund', input: '{"amount":3000}' }],
        },
        '请确认',
      ),
    ]);
    assert.deepEqual(c?.failures, []);
    // 次数是两轮之和：漏合并会让它变成「只有最后一轮」的 1 —— 恰好看不出少了一轮
    assert.equal(c?.toolCalls, 2);
  });

  it('任一轮没报明细 ⇒ 整段算没报（不拿半份当真值）', async () => {
    const c = await runTurns([
      a2a({ toolCallCount: 1 }),
      a2a(
        { toolCallCount: 1, toolInvocations: [{ tool: 'issue_refund', input: '{"amount":3000}' }] },
        '请确认',
      ),
    ]);
    // 第 1 轮没报 ⇒ 「第 1 轮是不是查过」无从得知，只能判「验不了」
    assert.match(c?.failures.join(' ') ?? '', /无法验证：远端没报 toolInvocations/);
  });
});
