import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { discoverAssets } from '../src/assets/discover.ts';
import { loadConfig } from '../src/config.ts';
import { runSuite } from '../src/evals/run.ts';
import { createRemoteRunner } from '../src/run/remote.ts';
import { type A2AMetadata, readingsOf } from '../src/run/remote-metadata.ts';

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

async function runOne(metadata: Record<string, unknown>) {
  const root = project({
    '.env': 'ANTHROPIC_API_KEY=sk-fake\n',
    'agents/main.md': '---\ndescription: 主 agent\n---\n你是执行者。\n',
    'evals/one.md': ONE_CASE,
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
