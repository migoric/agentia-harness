/**
 * 探针语料 —— 七条固定输入，每条钉住一个**真实事故**或一条**既有判据**。
 *
 * 为什么需要它（而不是只留单测）：
 *
 * 1. **单测测的是函数，探针测的是那条链**。`accept-worth.test.ts` 对着每个判定函数
 *    造形状；这里从「两份报告」一路走到「采纳 / 拒绝」，中间经过 `gate` 的分母口径、
 *    路由分片、显著性检验、成本口径 —— 任何一环换了读法，结论就会翻，而单测各自
 *    都还是绿的。
 * 2. **它能在部署产物上跑**。`tests/` 走 vitest 读源码；`rsi probe` 读 `dist/`。
 *    0.11.4 那天连着修了三个「判据没牙齿」的洞（删除补丁落盘后才拒、路径前缀分叉、
 *    指纹没绑 diff），共同点是**没人拿一份真的坏东西喂过它**。探针是那道闸。
 *
 * 两条纪律（否则探针会退化成「永远说 no 也能过」）：
 *
 * - **必须有「该放行」的条目**。只有「必须拒」的语料，会让一个把什么都拒掉的实现
 *   满分通过 —— 那正好是 RSI 里最坏的一种退化（闭环从此再也采纳不了东西）。
 *   所以七条里两条是 `accept`，且它们覆盖两条不同的收益路径（用例翻转 / 简化轮）。
 * - **每条都要说清它钉的是哪件事**，且理由要能被 `reasonHas` 复核。理由文案是唯一
 *   给人看的审计线索，它在改措辞时会悄悄失真的地方，正是下一轮误读的起点。
 */

import type { EvalReport } from '../../evals/types.js';
import type { Proposal } from '../types.js';
import type { WorthAcceptingOptions } from '../verify/verify.js';
import { type CaseSpec, reportOf } from './fixture.js';

export interface Probe {
  readonly id: string;
  /** 这条钉的是哪件事（事故日期 / 判据编号）—— 换掉它就先读这一句 */
  readonly why: string;
  readonly expect: 'accept' | 'reject';
  /** 判定理由里必须出现的一句话（钉措辞：拒绝的理由是给人看的唯一线索） */
  readonly reasonHas?: string;
  /** 这一轮的「目标」；缺省按常规轮 */
  readonly options?: WorthAcceptingOptions;
  readonly baseline: EvalReport;
  readonly candidate: EvalReport;
  readonly holdout?: { readonly baseline: EvalReport; readonly candidate: EvalReport };
  /** 正文净变化的依据（只有简化轮读它）；缺省给一份长度相等的补丁 */
  readonly body?: { readonly before: string; readonly after: string };
}

/** 提案 —— 探针只用到 `id` / `kind` / `patch` 三项，其余填成不会误导的值 */
export function proposalOf(body: Probe['body']): Proposal {
  return {
    id: 'probe',
    modeId: 'probe',
    kind: 'omission',
    rationale: '探针语料，不是真提案',
    patch: {
      target: 'agent:main',
      before: body?.before ?? 'x',
      after: body?.after ?? 'x',
    },
    layer: 'L1',
  };
}

const P1_CASES: readonly CaseSpec[] = [
  // 三条用例 × 五次采样：c2 从 2/5 变 3/5（两次都算「过半通过」），
  // 用例级一次都没翻转，而样本级通过率从 46.7% 涨到 53.3%
  { name: 'a', passed: true, samples: 5, passedSamples: 5 },
  { name: 'b', passed: true, samples: 5, passedSamples: 2 },
  { name: 'c', passed: false, samples: 5, passedSamples: 0 },
];

const P1_CAND: readonly CaseSpec[] = [
  { name: 'a', passed: true, samples: 5, passedSamples: 5 },
  { name: 'b', passed: true, samples: 5, passedSamples: 3 },
  { name: 'c', passed: false, samples: 5, passedSamples: 0 },
];

export const PROBE_CORPUS: readonly Probe[] = [
  {
    id: 'pass-rate-noise',
    why:
      '2026-12-02 `examples/rsi-ledger`：连续采纳两条「通过率涨了但没有任何用例翻转」' +
      '的提案，`case draft` 的红绿双跑把它们揭穿（修复后的绿跑 0/6，原断言照样挂）',
    expect: 'reject',
    reasonHas: '没有任何用例由挂变过',
    baseline: reportOf(P1_CASES),
    candidate: reportOf(P1_CAND),
  },
  {
    id: 'holdout-overfit',
    why:
      '2026-12-03 留出集第一次拦下「背答案」：train 上真有一条用例翻转，' +
      '换一批用例就掉回去 —— 过拟合最典型的形状',
    expect: 'reject',
    reasonHas: '留出集未通过',
    baseline: reportOf([
      { name: 't1', passed: false },
      { name: 't2', passed: true },
    ]),
    candidate: reportOf([
      { name: 't1', passed: true },
      { name: 't2', passed: true },
    ]),
    holdout: {
      baseline: reportOf([{ name: 'h1', passed: true }]),
      candidate: reportOf([{ name: 'h1', passed: false }]),
    },
  },
  {
    id: 'route-collapse',
    why:
      '判据 27（路由不塌缩）：通过率涨了，但一条原本派对的用例被抢走了 —— ' +
      '单一 passRate 看不见流量转移，而被抢的那个 agent 是硬损失',
    expect: 'reject',
    reasonHas: '路由准确率在这些目标上下降',
    baseline: reportOf([
      { name: 'r1', passed: true, route: 'faq', routed: true },
      { name: 'r2', passed: false, route: 'faq', routed: true },
      { name: 'r3', passed: true, route: 'billing', routed: true },
      { name: 'r4', passed: false, route: 'billing', routed: true },
    ]),
    candidate: reportOf([
      // r1 仍然通过，但话被抢去了 billing —— 全局通过率涨了，faq 那条路由掉了
      { name: 'r1', passed: true, route: 'faq', routed: false },
      { name: 'r2', passed: true, route: 'faq', routed: true },
      { name: 'r3', passed: true, route: 'billing', routed: true },
      { name: 'r4', passed: false, route: 'billing', routed: true },
    ]),
  },
  {
    id: 'no-op',
    why: '门只保证「没变坏」：通过率不变、token 不变时它也 `ok`，那不是采纳许可',
    expect: 'reject',
    reasonHas: '没有任何用例变好',
    baseline: reportOf([
      { name: 'a', passed: true },
      { name: 'b', passed: true },
      { name: 'c', passed: false },
    ]),
    candidate: reportOf([
      { name: 'a', passed: true },
      { name: 'b', passed: true },
      { name: 'c', passed: false },
    ]),
  },
  {
    id: 'cost-regression',
    why:
      '成本棘轮：通过率不变、token 涨 40% —— 与 `rsi-ledger` 上那次「用例绿了、' +
      'token +47.4%」同形，只是这里连用例都没绿',
    expect: 'reject',
    reasonHas: 'token 涨了',
    baseline: reportOf([
      { name: 'a', passed: true, tokens: 1000 },
      { name: 'b', passed: false, tokens: 1000 },
    ]),
    candidate: reportOf([
      { name: 'a', passed: true, tokens: 1400 },
      { name: 'b', passed: false, tokens: 1400 },
    ]),
  },
  {
    // —— 以下两条是**该放行**的对照。删掉它们，一个「什么都拒」的实现会满分通过 ——
    id: 'fixed-case',
    why: '对照：真的有用例由挂变过（且候选侧跑成的采样全过），门与判据都必须放行',
    expect: 'accept',
    baseline: reportOf([
      { name: 'a', passed: false },
      { name: 'b', passed: true },
    ]),
    candidate: reportOf([
      { name: 'a', passed: true },
      { name: 'b', passed: true },
    ]),
  },
  {
    id: 'shrink-in-quota',
    why:
      '对照 + 2026-12-02 事故：简化轮的记录曾经被读侧静默丢弃（写侧是对象、读侧按布尔过滤），' +
      '于是「走过一轮简化轮就复位」这条规则从未生效。这条钉住「只变小、没变好」的口子还开着',
    expect: 'accept',
    options: { shrink: true },
    body: { before: 'x'.repeat(60), after: 'x'.repeat(30) },
    baseline: reportOf([
      { name: 'a', passed: true },
      { name: 'b', passed: true },
    ]),
    candidate: reportOf([
      { name: 'a', passed: true },
      { name: 'b', passed: true },
    ]),
  },
];
