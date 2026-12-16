import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { call, makeProject, serve } from './control-helpers.ts';

/**
 * 数据飞轮入口：OTLP/JSON trace 摄入 → 落 traces.jsonl（幂等）→ 列表 /
 * 回流成用例草稿（与 harness harvest 同一口径）。
 */
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
function otlpBody(traceId = TRACE_ID) {
  return {
    resourceSpans: [
      {
        scopeSpans: [
          {
            spans: [
              {
                traceId,
                spanId: 'aaaaaaaaaaaaaaaa',
                name: 'main',
                startTimeUnixNano: '1700000000000000000',
                endTimeUnixNano: '1700000000500000000',
                attributes: [
                  { key: 'promptVersion', value: { stringValue: 'v1-abc' } },
                  { key: 'stop_reason', value: { stringValue: 'end_turn' } },
                  { key: 'gen_ai.operation.name', value: { stringValue: 'invoke_agent' } },
                ],
                status: { code: 1 },
              },
              {
                traceId,
                spanId: 'bbbbbbbbbbbbbbbb',
                parentSpanId: 'aaaaaaaaaaaaaaaa',
                name: 'claude-opus-5',
                startTimeUnixNano: '1700000000100000000',
                endTimeUnixNano: '1700000000400000000',
                attributes: [
                  { key: 'usage.inputTokens', value: { intValue: '120' } },
                  { key: 'usage.outputTokens', value: { intValue: '30' } },
                  { key: 'usage.cacheReadTokens', value: { intValue: '0' } },
                  { key: 'usage.cacheCreationTokens', value: { intValue: '0' } },
                  { key: 'usage.costEstimate', value: { doubleValue: 0.002 } },
                  { key: 'gen_ai.operation.name', value: { stringValue: 'chat' } },
                ],
                events: [
                  {
                    timeUnixNano: '1700000000150000000',
                    name: 'tool.input',
                    attributes: [
                      { key: 'tool', value: { stringValue: 'refund' } },
                      { key: 'input', value: { stringValue: '{"order":"o1"}' } },
                    ],
                  },
                ],
                status: { code: 1 },
              },
              {
                traceId,
                spanId: 'cccccccccccccccc',
                parentSpanId: 'bbbbbbbbbbbbbbbb',
                name: 'shop-skill',
                startTimeUnixNano: '1700000000200000000',
                endTimeUnixNano: '1700000000300000000',
                attributes: [{ key: 'subagent', value: { stringValue: 'billing' } }],
                status: { code: 2, message: '下游 500' },
              },
            ],
          },
        ],
      },
    ],
  };
}

describe('OTLP trace 摄入与回流', () => {
  it('POST /v1/traces 落盘、幂等、列表可读', async () => {
    const root = makeProject();
    const s = await serve(root);
    try {
      const first = await call(s.base, 'POST', '/v1/traces', { body: otlpBody() });
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.deepEqual(first.body.partialSuccess, {});

      const file = join(root, '.workspace', 'traces.jsonl');
      assert.equal(existsSync(file), true);
      assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 1);

      // 同一条 trace 重发：幂等，不重复追加
      const again = await call(s.base, 'POST', '/v1/traces', { body: otlpBody() });
      assert.equal(again.status, 200);
      assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 1);

      const listed = await call(s.base, 'GET', '/api/traces?status=error');
      assert.equal(listed.status, 200);
      const traces = listed.body.traces as Array<Record<string, unknown>>;
      assert.equal(traces.length, 1);
      assert.equal(traces[0]?.traceId, TRACE_ID);
      assert.equal(traces[0]?.status, 'error');
      assert.equal(traces[0]?.spans, 3);
      assert.equal(traces[0]?.toolCalls, 1);
      assert.equal(traces[0]?.tokens, 150);
      assert.equal(traces[0]?.costUsd, 0.002);
      assert.equal(traces[0]?.promptVersion, 'v1-abc');
    } finally {
      await s.close();
    }
  });

  it('形状不对的 body 直接 400（不静默丢）', async () => {
    const root = makeProject();
    const s = await serve(root);
    try {
      const bad = await call(s.base, 'POST', '/v1/traces', { body: { nope: true } });
      assert.equal(bad.status, 400);
      assert.equal(bad.body.code, 'control.invalid');
      assert.match(String(bad.body.error), /resourceSpans/);
    } finally {
      await s.close();
    }
  });

  it('POST /api/traces/:id/harvest 生成用例草稿；缺 task 400、重名 409', async () => {
    const root = makeProject();
    const s = await serve(root);
    try {
      await call(s.base, 'POST', '/v1/traces', { body: otlpBody() });
      const noTask = await call(s.base, 'POST', `/api/traces/${TRACE_ID}/harvest`, { body: {} });
      assert.equal(noTask.status, 400);

      const made = await call(s.base, 'POST', `/api/traces/${TRACE_ID}/harvest`, {
        body: { task: '帮我把订单 o1 退款', name: 'svc-refund' },
      });
      assert.equal(made.status, 200, JSON.stringify(made.body));
      assert.equal(made.body.name, 'svc-refund');
      const text = readFileSync(join(root, 'evals', 'svc-refund.md'), 'utf8');
      assert.match(text, /expect_ok: true/);
      assert.match(text, /帮我把订单 o1 退款/);
      assert.match(String(made.body.summary), /工具=refund\(1\)/);
      assert.match(String(made.body.summary), /子 agent|status=error/);

      const dup = await call(s.base, 'POST', `/api/traces/${TRACE_ID}/harvest`, {
        body: { task: '同一个', name: 'svc-refund' },
      });
      assert.equal(dup.status, 409);
    } finally {
      await s.close();
    }
  });
});
