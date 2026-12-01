import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BOARD_VIEWS_CASES } from '../../src/server/page/views-cases.ts';

/**
 * 报告详情的「逐条用例」是**一段拼进内联脚本的字符串**，所以任何语法错、或者
 * 变量用到未赋值的那一刻，typecheck 与单测都看不见 —— 它只在浏览器里炸，而且炸的是
 * 整个详情页（`Cannot read properties of undefined (reading 'judge')`）。
 *
 * 这里把那一个函数真跑一遍：DOM 用最小的桩，够 appendChild / setAttribute / style 就行。
 * 目的是拦住「渲染期才炸」这一类，而不是验证像素。
 */

interface FakeNode {
  tag: string;
  className: string;
  textContent: string;
  children: FakeNode[];
  style: Record<string, unknown>;
  attrs: Record<string, string>;
  appendChild(n: FakeNode): FakeNode;
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  title?: string;
  onclick?: unknown;
  nextSibling?: FakeNode;
  colSpan?: number;
}

function node(tag: string, className = '', text?: unknown): FakeNode {
  const n: FakeNode = {
    tag,
    className,
    textContent: text === undefined ? '' : String(text),
    children: [],
    style: {},
    attrs: {},
    appendChild(c: FakeNode) {
      this.children.push(c);
      return c;
    },
    setAttribute(k: string, v: string) {
      this.attrs[k] = v;
    },
    getAttribute(k: string) {
      return this.attrs[k] ?? null;
    },
  };
  return n;
}

function flatten(n: FakeNode, out: string[] = []): string[] {
  if (n.textContent) out.push(n.textContent);
  for (const c of n.children) flatten(c, out);
  return out;
}

/** 按条件找节点：表格结构类的断言（列数、colSpan）用得上 */
function find(n: FakeNode, pred: (x: FakeNode) => boolean): FakeNode[] {
  const out: FakeNode[] = pred(n) ? [n] : [];
  for (const c of n.children) out.push(...find(c, pred));
  return out;
}

/** 把模板里的 casesPanel 取出来执行，拿到真正的函数 */
function loadCasesPanel(): (cases: unknown[], rawCases?: unknown[]) => { body: FakeNode } {
  const src = BOARD_VIEWS_CASES;
  assert.ok(src.includes('function casesPanel'), '模板里应当有 casesPanel');
  const el = (tag: string, cls?: string, text?: unknown) => node(tag, cls ?? '', text);
  const panel = () => ({ body: node('div'), title: '逐条用例' });
  const pill = (text: string, kind?: string) => node('span', kind ?? '', text);
  const tok = (n: unknown) => `${String(n)} tok`;
  const document = { createTextNode: (t: unknown) => node('#text', '', t) };
  // 只跑一个函数：多余的顶层语句会在这里被执行，所以模板必须保持「只有一个函数」
  const fn = new Function('el', 'panel', 'pill', 'tok', 'document', `${src}\nreturn casesPanel;`)(
    el,
    panel,
    pill,
    tok,
    document,
  );
  return fn as (cases: unknown[], rawCases?: unknown[]) => { body: FakeNode };
}

const caseOf = (over: Record<string, unknown> = {}) => ({
  name: 'refund-shipped',
  passed: true,
  tokens: 1650,
  iterations: 2,
  durationMs: 153,
  failures: [],
  ...over,
});

describe('看板 · 报告详情的逐条用例', () => {
  it('原件缺席时不炸（rawCases 为空是正常情况：库里的摘要没有这些读数）', () => {
    const panel = loadCasesPanel();
    assert.doesNotThrow(() => panel([caseOf()], undefined));
    assert.doesNotThrow(() => panel([caseOf()], []));
  });

  it('用例名在原件里对不上号时不炸', () => {
    const panel = loadCasesPanel();
    assert.doesNotThrow(() => panel([caseOf({ name: '别的用例' })], [{ name: 'x' }]));
  });

  it('有原件时把副作用、记忆键、判官都渲染出来', () => {
    const panel = loadCasesPanel();
    const out = panel(
      [caseOf()],
      [
        {
          name: 'refund-shipped',
          effects: [{ path: 'orders.42.status', expected: 'refunded', actual: 'refunded' }],
          memoryKeys: ['profile', 'tickets'],
          judge: { yes: 1, total: 2, gate: true, misses: ['是否说明了到账时间？'] },
        },
      ],
    );
    const text = flatten(out.body).join(' | ');
    assert.match(text, /外部状态（工具桩世界）/);
    assert.match(text, /orders\.42\.status/);
    assert.match(text, /记忆 profile, tickets/);
    assert.match(text, /判官 1\/2（参与判定）/);
    assert.match(text, /判官：不合格项/);
    assert.match(text, /是否说明了到账时间/);
  });

  it('判官故障时说的是「未给出结论」，不是 0 分', () => {
    const panel = loadCasesPanel();
    const text = flatten(
      panel([caseOf()], [{ name: 'refund-shipped', judge: { yes: 0, total: 0, error: '超时' } }])
        .body,
    ).join(' | ');
    assert.match(text, /判官未给出结论/);
  });
  it('工具调用单列一列：0（跑了没调）与没读数（破折号）长得不一样', () => {
    const panel = loadCasesPanel();
    const zero = flatten(panel([caseOf({ toolCalls: 0 })], undefined).body).join(' | ');
    const none = flatten(panel([caseOf()], undefined).body).join(' | ');
    assert.match(zero, /工具/);
    assert.match(zero, /\| 0 \|/);
    assert.match(none, /—/);
  });

  it('详情行跨满整行：colSpan 跟着表头列数走，不是写死的数字', () => {
    const panel = loadCasesPanel();
    const body = panel([caseOf()], undefined).body;
    const heads = find(body, (n) => n.tag === 'th');
    const detailTd = find(body, (n) => n.tag === 'td' && n.colSpan !== undefined);
    assert.equal(heads.length, 7, '表头列数变了就把这个数字一起改');
    assert.equal(detailTd.length, 1, '每条用例恰好一个详情格');
    const cell = detailTd[0];
    assert.ok(cell !== undefined);
    assert.equal(cell.colSpan, heads.length, '详情格的 colSpan 必须等于表头列数');
  });
});
