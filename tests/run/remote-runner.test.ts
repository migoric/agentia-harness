/**
 * 远程 runner（`harness eval --remote`）。
 *
 * 这里钉的是**口径**而不是「能不能发请求」：远程报什么就记什么，报不出来就如实是
 * 未知 —— 绝不能拿本地配置补一个看起来合理的数。跨服务评测最坏的失效方式不是报错，
 * 而是「报告里的 token 是本地估的、模型是本地配置的」，于是线上那条链路到底花了多少
 * 永远没人知道。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createRemoteRunner } from '../../src/run/remote/remote.ts';

function fakeFetch(
  body: unknown,
  init: { status?: number; capture?: (url: string, payload: unknown) => void } = {},
): typeof fetch {
  return (async (url: string, opts: RequestInit) => {
    init.capture?.(String(url), JSON.parse(String(opts.body)));
    const status = init.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

test('正常路径：文本、tokens、模型都从对方报的 metadata 读', async () => {
  let seenUrl = '';
  let seenBody: unknown;
  const runner = createRemoteRunner({
    baseUrl: 'http://svc:18080/',
    token: 'k',
    fetchImpl: fakeFetch(
      {
        result: {
          kind: 'task',
          id: 'task-1',
          status: { state: 'completed' },
          artifacts: [{ parts: [{ text: '三条要点…' }] }],
          metadata: {
            model: 'deepseek-v4-flash',
            usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 0.0012 },
            iterations: 2,
          },
        },
      },
      {
        capture: (u, b) => {
          seenUrl = u;
          seenBody = b;
        },
      },
    ),
    agentId: 'report',
  });

  const out = await runner.run('任务甲');
  assert.equal(out.text, '三条要点…');
  assert.equal(out.ok, true);
  assert.equal(out.tokens, 150, 'token 必须来自对方，不能是本地估的');
  assert.equal(out.costUsd, 0.0012);
  assert.equal(out.costNote, undefined, '有成本读数时不该有 costNote');
  assert.equal(out.iterations, 2, '对方报了轮次就用它');
  assert.equal(runner.model, 'deepseek-v4-flash');
  assert.equal(seenUrl, 'http://svc:18080/agents/report/a2a', '给了 agentId 就直连，不经过意图层');
  // blocking:true 是关键：评测要结果，不要「已受理」
  const params = (seenBody as { params: { configuration: { blocking: boolean } } }).params;
  assert.equal(params.configuration.blocking, true);
});

test('不给 agentId ⇒ 走意图层 /a2a（routedTo 才有意义）', async () => {
  let seenUrl = '';
  const runner = createRemoteRunner({
    baseUrl: 'http://svc:18080',
    token: 'k',
    fetchImpl: fakeFetch(
      {
        result: {
          kind: 'message',
          parts: [{ text: '已派给账单助手' }],
          metadata: { routedTo: 'billing', model: 'm1', usage: { totalTokens: 10 } },
        },
      },
      { capture: (u) => (seenUrl = u) },
    ),
  });
  await runner.run('看发票');
  assert.equal(seenUrl, 'http://svc:18080/a2a');
  assert.equal(runner.model, 'm1');
});

test('对方不报 usage ⇒ tokens 0 且 costNote=unreported（不补猜）', async () => {
  const runner = createRemoteRunner({
    baseUrl: 'http://svc',
    token: 'k',
    fetchImpl: fakeFetch({
      result: { status: { state: 'completed' }, artifacts: [{ parts: [{ text: 'x' }] }] },
    }),
  });
  const out = await runner.run('t');
  assert.equal(out.tokens, 0);
  assert.equal(out.costUsd, undefined);
  assert.equal(out.costNote, 'unreported');
  assert.equal(runner.model, undefined, '没报模型就是不知道，不能填本地配置的');
});

test('报模型但没报成本 ⇒ costNote=unpriced', async () => {
  const runner = createRemoteRunner({
    baseUrl: 'http://svc',
    token: 'k',
    fetchImpl: fakeFetch({
      result: {
        status: { state: 'completed' },
        artifacts: [{ parts: [{ text: 'x' }] }],
        metadata: { model: 'm', usage: { inputTokens: 1, outputTokens: 1 } },
      },
    }),
  });
  const out = await runner.run('t');
  assert.equal(out.costNote, 'unpriced');
});

test('HTTP 非 2xx 与 JSON-RPC error 都要响亮，不能当「跑完了但没输出」', async () => {
  const bad = createRemoteRunner({
    baseUrl: 'http://svc',
    token: 'k',
    fetchImpl: fakeFetch({ error: 'x' }, { status: 500 }),
  });
  await assert.rejects(() => bad.run('t'), /HTTP 500/);

  const rpcErr = createRemoteRunner({
    baseUrl: 'http://svc',
    token: 'k',
    fetchImpl: fakeFetch({ error: { code: -32001, message: '任务不存在' } }),
  });
  await assert.rejects(() => rpcErr.run('t'), /-32001/);
});

test('意图层：派单三态才是成败依据（done 才算通过，needs_input 是挂起）', async () => {
  const mk = (status: string) =>
    createRemoteRunner({
      baseUrl: 'http://svc',
      token: 'k',
      fetchImpl: fakeFetch({
        result: {
          kind: 'message',
          parts: [{ text: '…' }],
          metadata: {
            dispatch: { status, agentId: 'billing', reason: 'r' },
            usage: { totalTokens: 3 },
          },
        },
      }),
    });
  const done = await mk('done').run('t');
  assert.equal(done.ok, true);
  assert.equal(done.stopReason, 'end_turn');
  assert.equal(done.agent, 'billing', '实际承接者在 out.agent 里 —— routeAccuracy 的真值');

  const needs = await mk('needs_input').run('t');
  assert.equal(needs.ok, false, '需要人补信息不是「通过」');
  assert.equal(needs.stopReason, 'suspended');

  const accepted = await mk('accepted').run('t');
  assert.equal(accepted.ok, false, '还在跑不是「通过」');
  assert.equal(accepted.stopReason, 'accepted');

  const failed = await mk('failed').run('t');
  assert.equal(failed.ok, false);
  assert.equal(failed.stopReason, 'error');
  assert.match(failed.error?.message ?? '', /r/, '失败原因要带出来');
});

test('意图层派单 ⇒ 记成 subagent（归因靠它找「该改哪个资产」）', async () => {
  const runner = createRemoteRunner({
    baseUrl: 'http://svc',
    token: 'k',
    fetchImpl: fakeFetch({
      result: {
        kind: 'message',
        parts: [{ text: '好' }],
        metadata: { dispatch: { status: 'done', agentId: 'billing' }, usage: { totalTokens: 5 } },
      },
    }),
  });
  const out = await runner.run('查票');
  assert.deepEqual(out.subagents, ['billing'], '远程归因全靠这一项，空着就只能瞎猜');
  assert.equal(out.agent, 'billing');
});

test('直连模式（没有 dispatch）不把对方当 subagent', async () => {
  const runner = createRemoteRunner({
    baseUrl: 'http://svc',
    token: 'k',
    fetchImpl: fakeFetch({
      result: { status: { state: 'completed' }, metadata: { usage: { totalTokens: 5 } } },
    }),
  });
  const out = await runner.run('查票');
  assert.deepEqual(out.subagents, [], '直连时它自己就是主 agent，报成 subagent 会让归因绕一圈');
});

test('多轮共用同一个 contextId（换 id 就是换会话，历史接不上）', async () => {
  const ctxIds: string[] = [];
  let call = 0;
  const runner = createRemoteRunner({
    baseUrl: 'http://svc',
    token: 'k',
    fetchImpl: (async (_url: string, opts: RequestInit) => {
      const body = JSON.parse(String(opts.body)) as {
        params: { message: { contextId: string } };
      };
      ctxIds.push(body.params.message.contextId);
      call += 1;
      const text = call === 1 ? '第一轮' : '第二轮';
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            result: {
              kind: 'message',
              parts: [{ text }],
              metadata: {
                dispatch: { status: 'done', agentId: 'report' },
                usage: { totalTokens: 10 },
              },
            },
          }),
      } as unknown as Response;
    }) as unknown as typeof fetch,
  });
  const runTurns = runner.runTurns?.bind(runner);
  assert.ok(runTurns !== undefined, '远程 runner 必须支持多轮');
  const out = await runTurns(['先看 A', '那 B 呢']);
  assert.equal(ctxIds.length, 2);
  assert.equal(ctxIds[0], ctxIds[1], '两轮必须是同一个 contextId');
  assert.equal(out.text, '第二轮', '文本取最后一轮');
  assert.equal(out.tokens, 20, 'tokens 是两轮之和');
  assert.equal(out.turns, 2);
  assert.equal(out.ok, true);
  assert.equal(out.agent, 'report');
});

test('多轮：中间轮非正常收尾就中止，后续轮不执行', async () => {
  let call = 0;
  const runner = createRemoteRunner({
    baseUrl: 'http://svc',
    token: 'k',
    fetchImpl: (async () => {
      call += 1;
      const state = call === 1 ? 'done' : 'failed';
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            result: {
              kind: 'message',
              parts: [{ text: `r${call}` }],
              metadata: { dispatch: { status: state }, usage: { totalTokens: 7 } },
            },
          }),
      } as unknown as Response;
    }) as unknown as typeof fetch,
  });
  const runTurns = runner.runTurns?.bind(runner);
  assert.ok(runTurns !== undefined);
  const out = await runTurns(['一', '二', '三']);
  assert.equal(call, 2, '第二轮失败后不该发第三轮');
  assert.equal(out.turns, 3, '计划轮数仍是 3');
  assert.equal(out.failedTurn, 2, '失败轮次要指出是第几轮');
  assert.equal(out.ok, false);
});

test('非 completed 一律按非正常收尾（input-required 是挂起，不是通过）', async () => {
  for (const [state, reason] of [
    ['failed', 'error'],
    ['input-required', 'suspended'],
    ['canceled', 'cancelled'],
  ] as const) {
    const runner = createRemoteRunner({
      baseUrl: 'http://svc',
      token: 'k',
      fetchImpl: fakeFetch({
        result: { status: { state }, metadata: { usage: { totalTokens: 5 } } },
      }),
    });
    const out = await runner.run('t');
    assert.equal(out.ok, false, `${state} 不该算正常收尾`);
    assert.equal(out.stopReason, reason);
    assert.ok(out.error !== undefined);
  }
});

test('服务报了 toolCalls ⇒ skills / subagents 落到位，归因才有工具粒度', async () => {
  const runner = createRemoteRunner({
    baseUrl: 'http://svc:18080',
    token: 'k',
    fetchImpl: fakeFetch({
      result: {
        kind: 'task',
        id: 'task-3',
        status: { state: 'completed' },
        artifacts: [{ parts: [{ text: 'ok' }] }],
        metadata: {
          dispatch: { status: 'done', agentId: 'billing' },
          toolCalls: [
            { name: 'draft_report', calls: 2 },
            { name: 'refund_policy', calls: 1 },
            { name: 'researcher', calls: 1, subagent: true },
            { name: 'some_mcp_tool', calls: 1 },
          ],
        },
      },
    }),
    // 本地资产里有 draft_report / refund_policy；some_mcp_tool 不在名单里 ⇒ 不记成技能
    skillNames: new Set(['draft_report', 'refund_policy']),
  });

  const out = await runner.run('任务丙');
  assert.deepEqual(out.skills, ['draft_report', 'refund_policy']);
  assert.deepEqual(out.subagents, ['researcher'], '有 toolCalls 时用它判子 agent');
});

test('服务没报 toolCalls ⇒ subagents 退回 dispatch.agentId（老服务兼容）', async () => {
  const runner = createRemoteRunner({
    baseUrl: 'http://svc:18080',
    token: 'k',
    fetchImpl: fakeFetch({
      result: {
        kind: 'task',
        id: 'task-4',
        status: { state: 'completed' },
        artifacts: [{ parts: [{ text: 'ok' }] }],
        metadata: { dispatch: { status: 'done', agentId: 'report' } },
      },
    }),
    skillNames: new Set(['draft_report']),
  });

  const out = await runner.run('任务丁');
  assert.deepEqual(out.skills, [], '没读数就是空，不编');
  assert.deepEqual(out.subagents, ['report']);
});

test('多轮的 skills 合并去重（同一技能调 5 次不该出现 5 个名字）', async () => {
  const runner = createRemoteRunner({
    baseUrl: 'http://svc:18080',
    token: 'k',
    fetchImpl: fakeFetch({
      result: {
        kind: 'task',
        id: 'task-5',
        status: { state: 'completed' },
        artifacts: [{ parts: [{ text: 'ok' }] }],
        metadata: { toolCalls: [{ name: 'draft_report', calls: 1 }] },
      },
    }),
    skillNames: new Set(['draft_report']),
  });

  const turns = runner.runTurns;
  assert.ok(turns !== undefined, '远程 runner 必须提供多轮（静默按单轮跑会让多轮用例只测第一轮）');
  const out = await turns(['第一句', '第二句', '第三句']);
  assert.deepEqual(out.skills, ['draft_report']);
});

/* ------------------------------------------------------------------ *
 * 幂等 / 重试 / 非终态轮询 / 读数补查
 *
 * 这一段是「远程链路健壮性」的四条承诺，每条都对应一次真实可能发生的事故：
 * 重试把一轮跑成两个任务、服务重启回 503 就整轮失败、任务还在跑被判退化、
 * 意图入口只报 router 的 usage 于是成本被系统性低估。
 * ------------------------------------------------------------------ */

interface RpcRequest {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

interface FakeRpc {
  readonly impl: typeof fetch;
  readonly calls: RpcRequest[];
  /** 退避/轮询请求的时长（被注入的 sleep 记下来，测试不必真的等） */
  readonly sleeps: number[];
  readonly sleep: (ms: number) => Promise<void>;
}

/** 按 RPC 方法分派的假服务：`body` 是完整的 JSON-RPC 响应体 */
function fakeRpc(route: (req: RpcRequest) => { status?: number; body: unknown }): FakeRpc {
  const calls: RpcRequest[] = [];
  const sleeps: number[] = [];
  const impl = (async (_url: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body)) as RpcRequest;
    calls.push(req);
    const out = route(req);
    const status = out.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(out.body),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return {
    impl,
    calls,
    sleeps,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  };
}

function okMessage(metadata: Record<string, unknown> = {}): { body: unknown } {
  return {
    body: {
      result: { kind: 'message', parts: [{ text: '好' }], metadata },
    },
  };
}

test('message/send 带 messageId，且重试复用同一个（服务端幂等只认它）', async () => {
  let attempt = 0;
  const fake = fakeRpc(() => {
    attempt += 1;
    return attempt === 1
      ? { status: 503, body: { error: 'restarting' } }
      : okMessage({ dispatch: { status: 'done', agentId: 'report' }, usage: { totalTokens: 4 } });
  });
  const runner = createRemoteRunner({
    baseUrl: 'http://svc',
    token: 'k',
    fetchImpl: fake.impl,
    sleepImpl: fake.sleep,
  });

  const out = await runner.run('任务甲');
  assert.equal(out.ok, true, '503 之后重试成功，不该整轮失败');
  assert.equal(fake.calls.length, 2, '第一次 503 + 一次重试');
  const ids = fake.calls.map((c) => (c.params.message as { messageId?: string }).messageId);
  assert.ok(ids[0] !== undefined, 'message/send 必须带 messageId');
  assert.equal(ids[0], ids[1], '重试换 id 会让服务开第二个任务 —— 重试必须复用同一个 id');
  assert.match(ids[0] ?? '', /^eval-[^:]+:1:[0-9a-f]{12}$/, '稳定值 = contextId:turn:正文指纹');
});

test('多轮：同为一条逻辑请求 id 稳定，不同轮次 id 不同', async () => {
  const fake = fakeRpc((req) => {
    if (req.method === 'tasks/get') throw new Error('不该轮询：每轮都是终态');
    return okMessage({
      dispatch: { status: 'done', agentId: 'report' },
      usage: { totalTokens: 1 },
    });
  });
  const runner = createRemoteRunner({
    baseUrl: 'http://svc',
    token: 'k',
    fetchImpl: fake.impl,
    sleepImpl: fake.sleep,
  });
  await runner.runTurns?.(['先看 A', '那 B 呢']);
  const ids = fake.calls.map((c) => (c.params.message as { messageId?: string }).messageId);
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1], '轮次不同 ⇒ 不同的逻辑请求');
  assert.match(ids[1] ?? '', /:2:/, '第二轮要带 turn=2');
});

test('429/502/503/504 退避重试（3 次，200/600/1500ms±抖动）；4xx 与 500 不重试', async () => {
  for (const status of [429, 502, 503, 504]) {
    let n = 0;
    const fake = fakeRpc(() => {
      n += 1;
      return n <= 3
        ? { status, body: { error: 'busy' } }
        : okMessage({ dispatch: { status: 'done' }, usage: { totalTokens: 2 } });
    });
    const runner = createRemoteRunner({
      baseUrl: 'http://svc',
      token: 'k',
      fetchImpl: fake.impl,
      sleepImpl: fake.sleep,
    });
    const out = await runner.run('t');
    assert.equal(out.ok, true, `${status} 重试 3 次后应当成功`);
    assert.equal(fake.calls.length, 4, `${status} 应是 1 次 + 3 次重试`);
    assert.equal(fake.sleeps.length, 3);
    for (const [i, base] of [200, 600, 1500].entries()) {
      const delay = fake.sleeps[i] ?? 0;
      assert.ok(
        delay >= base * 0.8 && delay <= base * 1.2,
        `第 ${i + 1} 次退避应在 ${base}ms±20%，实际 ${delay}ms`,
      );
    }
  }

  for (const status of [400, 404, 500]) {
    let n = 0;
    const fake = fakeRpc(() => {
      n += 1;
      return { status, body: { error: 'boom' } };
    });
    const runner = createRemoteRunner({
      baseUrl: 'http://svc',
      token: 'k',
      fetchImpl: fake.impl,
      sleepImpl: fake.sleep,
    });
    await assert.rejects(() => runner.run('t'), new RegExp(`HTTP ${status}`));
    assert.equal(n, 1, `${status} 重试无意义 —— 重发只会更慢地失败`);
  }
});

test('退避重试用尽 ⇒ 抛清晰错误，且说明已经试过几次', async () => {
  const fake = fakeRpc(() => ({ status: 503, body: { error: 'down' } }));
  const runner = createRemoteRunner({
    baseUrl: 'http://svc',
    token: 'k',
    fetchImpl: fake.impl,
    sleepImpl: fake.sleep,
  });
  await assert.rejects(
    () => runner.run('t'),
    (e: unknown) =>
      e instanceof Error && /HTTP 503/.test(e.message) && /重试 3 次后仍失败/.test(e.message),
  );
  assert.equal(fake.calls.length, 4, '最后一次失败也要让人看见是第几次');
});

test('blocking 回 working / submitted ⇒ 用 tasks/get 轮询到终态（不是判失败）', async () => {
  for (const pending of ['working', 'submitted']) {
    let polls = 0;
    const fake = fakeRpc((req) => {
      if (req.method === 'tasks/get') {
        polls += 1;
        if (polls < 2)
          return { body: { result: { kind: 'task', id: 'task-9', status: { state: pending } } } };
        return {
          body: {
            result: {
              kind: 'task',
              id: 'task-9',
              status: { state: 'completed' },
              artifacts: [{ parts: [{ text: '轮询后的答案' }] }],
              metadata: { usage: { totalTokens: 12 }, toolCalls: [{ name: 'draft_report' }] },
            },
          },
        };
      }
      return { body: { result: { kind: 'task', id: 'task-9', status: { state: pending } } } };
    });
    const runner = createRemoteRunner({
      baseUrl: 'http://svc',
      token: 'k',
      fetchImpl: fake.impl,
      sleepImpl: fake.sleep,
      skillNames: new Set(['draft_report']),
    });

    const out = await runner.run('长任务');
    assert.equal(out.ok, true, `${pending} 是「还在跑」，不是失败`);
    assert.equal(out.text, '轮询后的答案', '终态 task 的正文才是这一轮的答案');
    assert.equal(out.tokens, 12);
    assert.deepEqual(out.skills, ['draft_report']);
    const gets = fake.calls.filter((c) => c.method === 'tasks/get');
    assert.equal(gets.length, 2);
    assert.equal(gets[0]?.params.id, 'task-9', '轮询要用 blocking 返回的 taskId');
  }
});

test('意图层回 accepted + taskId ⇒ 也走 tasks/get 等到终态', async () => {
  const fake = fakeRpc((req) => {
    if (req.method === 'tasks/get') {
      return {
        body: {
          result: {
            kind: 'task',
            id: 't-7',
            status: { state: 'completed' },
            artifacts: [{ parts: [{ text: '账单已查' }] }],
            metadata: { usage: { totalTokens: 9 } },
          },
        },
      };
    }
    return {
      body: {
        result: {
          kind: 'message',
          parts: [{ text: '已派给账单助手' }],
          metadata: {
            routedTo: 'billing',
            dispatch: { status: 'accepted', agentId: 'billing', taskId: 't-7' },
            usage: { totalTokens: 3 },
          },
        },
      },
    };
  });
  const runner = createRemoteRunner({
    baseUrl: 'http://svc',
    token: 'k',
    fetchImpl: fake.impl,
    sleepImpl: fake.sleep,
  });
  const out = await runner.run('查票');
  assert.equal(out.ok, true, 'accepted 是「意图层等超时了」，任务本身可能已经完成');
  assert.equal(out.stopReason, 'end_turn');
  assert.equal(out.text, '账单已查');
  assert.equal(out.tokens, 9, '派单结果按任务的读数记，不是 router 那次的');
});

test('有 taskId 但没 usage ⇒ 用 tasks/get 补一次（router 的用量不算这条用例的）', async () => {
  const fake = fakeRpc((req) => {
    if (req.method === 'tasks/get') {
      return {
        body: {
          result: {
            kind: 'task',
            id: 't1',
            status: { state: 'completed' },
            metadata: {
              usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 0.0012 },
              toolCalls: [{ name: 'billing_lookup' }],
              iterations: 3,
            },
          },
        },
      };
    }
    return {
      body: {
        result: {
          kind: 'message',
          parts: [{ text: '已派给账单助手' }],
          metadata: {
            routedTo: 'billing',
            taskId: 't1',
            dispatch: { status: 'done', agentId: 'billing', taskId: 't1' },
            model: 'router-model',
            usage: { totalTokens: 5 },
          },
        },
      },
    };
  });
  const runner = createRemoteRunner({
    baseUrl: 'http://svc',
    token: 'k',
    fetchImpl: fake.impl,
    sleepImpl: fake.sleep,
    skillNames: new Set(['billing_lookup']),
  });

  const out = await runner.run('查票');
  assert.equal(out.tokens, 150, 'router 自己那 5 个 token 不是这条用例的钱');
  assert.equal(out.costUsd, 0.0012);
  assert.equal(out.costNote, undefined, '补到的是真读数，不该再标「未报」');
  assert.equal(out.iterations, 3);
  assert.deepEqual(out.skills, ['billing_lookup'], 'toolCalls 也要靠这次补查才有');
  assert.equal(fake.calls.filter((c) => c.method === 'tasks/get').length, 1);
});

test('任务已终态但读数缺失 ⇒ 仍补一次（终态不等于读数齐全）', async () => {
  const fake = fakeRpc((req) => {
    if (req.method === 'tasks/get') {
      return {
        body: {
          result: {
            kind: 'task',
            id: 't-2',
            status: { state: 'completed' },
            metadata: { usage: { totalTokens: 21 } },
          },
        },
      };
    }
    // 意图层已经等到 done（任务终态），但响应的 usage 只有 router 那次 run、也没有 toolCalls
    return {
      body: {
        result: {
          kind: 'message',
          parts: [{ text: '账单已查' }],
          metadata: {
            routedTo: 'billing',
            taskId: 't-2',
            dispatch: { status: 'done', agentId: 'billing', taskId: 't-2' },
          },
        },
      },
    };
  });
  const runner = createRemoteRunner({
    baseUrl: 'http://svc',
    token: 'k',
    fetchImpl: fake.impl,
    sleepImpl: fake.sleep,
  });
  const out = await runner.run('任务丁');
  assert.equal(out.ok, true);
  assert.equal(out.tokens, 21, '终态只说明任务结束，不代表 usage 一起报了');
  assert.equal(out.costNote, 'unpriced', '有计量无成本 ⇒ 未定价，不是「未报」');
});

test('补查失败 ⇒ 显式未知（costUsd undefined / costNote unreported），绝不填 0', async () => {
  const fake = fakeRpc((req) => {
    if (req.method === 'tasks/get') return { status: 503, body: { error: 'store down' } };
    return {
      body: {
        result: {
          kind: 'message',
          parts: [{ text: '已派给账单助手' }],
          metadata: {
            routedTo: 'billing',
            taskId: 't1',
            dispatch: { status: 'done', agentId: 'billing', taskId: 't1' },
          },
        },
      },
    };
  });
  const runner = createRemoteRunner({
    baseUrl: 'http://svc',
    token: 'k',
    fetchImpl: fake.impl,
    sleepImpl: fake.sleep,
  });
  const out = await runner.run('查票');
  assert.equal(out.ok, true, '补查失败不该把一条跑完的用例判成失败');
  assert.equal(out.costUsd, undefined, '拿不到就是 undefined —— 0 会让成本门静默失效');
  assert.equal(out.costNote, 'unreported');
  assert.equal(out.tokens, 0);
  assert.deepEqual(out.skills, [], '没读数就是空，不编');
});
