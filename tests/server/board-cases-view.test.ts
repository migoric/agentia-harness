import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { renderToString } from 'preact-render-to-string';
import { CasesPanel } from '../../src/server/page/client/cases.ts';
import { html } from '../../src/server/page/client/html.ts';

/**
 * 报告详情的「逐条用例」现在是真正的 Preact 组件（htm 模板）。
 *
 * 这里用 preact-render-to-string 把组件渲染成 HTML：
 * - 原件缺席 / 用例名对不上号时不炸；
 * - 展开后的详情把副作用、记忆键、判官都渲染出来；
 * - 判官故障说「未给出结论」而不是 0 分；
 * - 工具调用 0 与「没读数」长得不一样；
 * - 详情行的 colSpan 跟着表头列数走。
 */

const caseOf = (over: Record<string, unknown> = {}) => ({
  name: 'refund-shipped',
  passed: true,
  tokens: 1650,
  iterations: 2,
  durationMs: 153,
  failures: [],
  ...over,
});

function renderPanel(
  cases: Record<string, unknown>[],
  rawCases?: Record<string, unknown>[],
  defaultExpanded?: string[],
): string {
  return renderToString(
    html`<${CasesPanel}
      cases=${cases}
      rawCases=${rawCases}
      defaultExpanded=${defaultExpanded}
    />`,
  );
}

describe('看板 · 报告详情的逐条用例', () => {
  it('原件缺席时不炸（rawCases 为空是正常情况：库里的摘要没有这些读数）', () => {
    assert.doesNotThrow(() => renderPanel([caseOf()], undefined));
    assert.doesNotThrow(() => renderPanel([caseOf()], []));
  });

  it('用例名在原件里对不上号时不炸', () => {
    assert.doesNotThrow(() => renderPanel([caseOf({ name: '别的用例' })], [{ name: 'x' }]));
  });

  it('展开后有原件时把副作用、记忆键、判官都渲染出来', () => {
    const out = renderPanel(
      [caseOf()],
      [
        {
          name: 'refund-shipped',
          effects: [{ path: 'orders.42.status', expected: 'refunded', actual: 'refunded' }],
          memoryKeys: ['profile', 'tickets'],
          judge: { yes: 1, total: 2, gate: true, misses: ['是否说明了到账时间？'] },
        },
      ],
      ['refund-shipped'],
    );
    assert.match(out, /外部状态（工具桩世界）/);
    assert.match(out, /orders\.42\.status/);
    assert.match(out, /记忆 profile, tickets/);
    assert.match(out, /判官 1\/2（参与判定）/);
    assert.match(out, /判官：不合格项/);
    assert.match(out, /是否说明了到账时间/);
  });

  it('判官故障时说的是「未给出结论」，不是 0 分', () => {
    const out = renderPanel(
      [caseOf()],
      [{ name: 'refund-shipped', judge: { yes: 0, total: 0, error: '超时' } }],
      ['refund-shipped'],
    );
    assert.match(out, /判官未给出结论/);
  });

  it('工具调用单列一列：0（跑了没调）与没读数（破折号）长得不一样', () => {
    const zero = renderPanel([caseOf({ toolCalls: 0 })], undefined);
    const none = renderPanel([caseOf()], undefined);
    assert.match(zero, /<td class="num"[^>]*>0<\/td>/);
    assert.match(none, /<td class="num muted"[^>]*>—<\/td>/);
  });

  it('详情行跨满整行：colSpan 跟着表头列数走，不是写死的数字', () => {
    const out = renderPanel([caseOf()], undefined, ['refund-shipped']);
    const heads = out.match(/<th\b[^>]*>/g) ?? [];
    const detailTd = out.match(/<td[^>]*colspan="(\d+)"[^>]*>/i);
    assert.equal(heads.length, 7, '表头列数变了就把这个数字一起改');
    assert.ok(detailTd, '展开后应当恰好有一个详情格');
    assert.equal(Number(detailTd[1]), heads.length, '详情格的 colSpan 必须等于表头列数');
  });
});
