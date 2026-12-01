import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { noisyRouteDrops, routeDrops, routeSlices } from '../../src/evals/report/route-slices.ts';
import { aggregateSamples } from '../../src/evals/run/sample.ts';
import type { CaseResult, EvalCase } from '../../src/evals/types.ts';

const CASE: EvalCase = {
  name: 'r1',
  task: '把这条请求派出去',
  expect: {},
  route: 'billing',
  path: 'evals/r1.md',
};

function sample(routedTo: string | undefined, passed = true): CaseResult {
  return {
    name: 'r1',
    task: '把这条请求派出去',
    passed,
    failures: [],
    tokens: 10,
    costUsd: 0.001,
    iterations: 1,
    durationMs: 10,
    stopReason: 'end_turn',
    excerpt: `${routedTo ?? 'none'}${passed ? '' : '!'}`,
    skills: [],
    subagents: [],
    ...(routedTo === undefined ? {} : { routedTo }),
  };
}

describe('路由读数的采样聚合（H-1）', () => {
  it('3 次派给 A/A/B ⇒ 取多数派 A，并记下 1 个分歧样本', () => {
    const out = aggregateSamples(CASE, [sample('billing'), sample('billing'), sample('help')]);
    assert.equal(out.routedTo, 'billing');
    assert.equal(out.routeDisagreement, 1);
  });

  it('3 次全部派给 A ⇒ 不带分歧字段（与老报告的读法一致）', () => {
    const out = aggregateSamples(CASE, [sample('billing'), sample('billing'), sample('billing')]);
    assert.equal(out.routedTo, 'billing');
    assert.equal(out.routeDisagreement, undefined, '一条都没分歧时不写这个键');
  });

  it('平票按字典序取，两次聚合得到同一个读数（报告要能逐字节比对）', () => {
    const a = aggregateSamples(CASE, [sample('help'), sample('billing')]);
    const b = aggregateSamples(CASE, [sample('billing'), sample('help')]);
    assert.equal(a.routedTo, 'billing');
    assert.equal(a.routedTo, b.routedTo);
    assert.equal(a.routeDisagreement, 1);
  });

  it('代表样本是失败样本，也不影响路由读数 —— 这正是此前被读错的那一处', () => {
    // 第一次通过且派对，第二次失败且派错：旧的实现取 `rep.routedTo`（失败优先）
    // ⇒ 报「派错了」，于是一条 1/2 的抖动被读成 100% → 0%
    const out = aggregateSamples(CASE, [sample('billing', true), sample('help', false)]);
    assert.equal(out.excerpt, 'help!', '代表样本仍是失败那次（诊断要看现场）');
    assert.equal(out.routedTo, 'billing', '2 次里 1 次派对，多数派仍是 billing（平票取字典序）');
    assert.equal(out.routeDisagreement, 1);
  });

  it('有样本没报路由 ⇒ 整体缺席（「不知道」不等于「派给了默认 agent」）', () => {
    const out = aggregateSamples(CASE, [sample('billing'), sample(undefined)]);
    assert.equal(out.routedTo, undefined);
    assert.equal(out.routeDisagreement, undefined);
  });
});

describe('分片：命中保守、判决只认确定下降（H-1）', () => {
  const slice = (over: Partial<CaseResult>) => ({ ...sample('help'), ...over });

  it('有分歧的用例不算命中', () => {
    const s = routeSlices([
      slice({ expectRoute: 'billing', routedTo: 'billing', routeDisagreement: 1 }),
      slice({ expectRoute: 'billing', routedTo: 'billing' }),
    ]);
    assert.equal(s?.[0]?.cases, 2);
    assert.equal(s?.[0]?.hit, 1, '有分歧的那条不算命中：3 次里 2 次派对仍是「有时不选中」');
    assert.equal(s?.[0]?.disagreement, 1);
  });

  it('有分歧的下降不算确定下降', () => {
    const before = [{ route: 'billing', cases: 2, hit: 2, accuracy: 1 }];
    const after = [{ route: 'billing', cases: 2, hit: 1, accuracy: 0.5, disagreement: 1 }];
    assert.deepEqual(routeDrops(before, after), [], '有分歧 ⇒ 不作判据');
    assert.equal(noisyRouteDrops(before, after).length, 1, '但要单独报出来');
  });

  it('没有分歧的下降仍然是确定下降', () => {
    const before = [{ route: 'billing', cases: 2, hit: 2, accuracy: 1 }];
    const after = [{ route: 'billing', cases: 2, hit: 1, accuracy: 0.5 }];
    assert.equal(routeDrops(before, after).length, 1);
    assert.deepEqual(noisyRouteDrops(before, after), []);
  });
});
