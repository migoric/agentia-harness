import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PROBE_CORPUS, type Probe } from '../../src/rsi/probe/corpus.js';
import { runProbes } from '../../src/rsi/probe/probe.js';

/**
 * 探针集自身的守卫 —— 三条，每条防一种具体的退化：
 *
 * 1. **语料必须真的全过**。它是判据，不是报告。
 * 2. **必须有「该放行」的条目**。只有「必须拒」的语料会让一个「什么都拒」的实现
 *    满分通过 —— 而那正是 RSI 最坏的一种退化（闭环从此再也采纳不了东西）。
 *    这条断言是语料的**结构约束**，不是文档约定：删掉 accept 条目，它会红。
 * 3. **核对机制本身要能报错**。把一条 reject 的期望改成 accept，必须出现 failed——
 *    否则「7 条全过」可能只是 runProbes 永远返回 ok。
 */
describe('判定链探针', () => {
  it('语料在当前实现上全部通过', () => {
    const report = runProbes();
    const bad = report.rows.filter((r) => !r.ok).map((r) => `${r.id}: ${r.reason}`);
    assert.deepEqual(bad, [], `探针不符：\n${bad.join('\n')}`);
    assert.equal(report.rows.length, PROBE_CORPUS.length);
  });

  it('语料里有必须放行的对照（否则「什么都拒」也能满分）', () => {
    const accept = PROBE_CORPUS.filter((p) => p.expect === 'accept');
    assert.ok(
      accept.length >= 2,
      `只有 ${accept.length} 条 accept —— 至少两条，且覆盖不同的收益路径`,
    );
    const reject = PROBE_CORPUS.filter((p) => p.expect === 'reject');
    assert.ok(reject.length >= accept.length, '拒绝条目应当不少于放行条目');
  });

  it('id 唯一（同一份报告里出现两条同名条目，读的人会以为其中之一没跑）', () => {
    const ids = PROBE_CORPUS.map((p) => p.id);
    assert.equal(new Set(ids).size, ids.length, `id 重复：${ids.join(', ')}`);
  });

  it('期望写错时会被判失败（核对机制本身不是恒真）', () => {
    const first = PROBE_CORPUS[0];
    assert.ok(first !== undefined);
    const flipped: Probe = { ...first, expect: 'accept' };
    const report = runProbes([flipped]);
    assert.equal(report.failed, 1);
    assert.equal(report.rows[0]?.got, 'reject');
  });

  it('判定链抛异常时算失败，且理由说清是抛了异常', () => {
    const broken = {
      ...PROBE_CORPUS[0],
      baseline: { nope: true },
    } as unknown as Probe;
    const report = runProbes([broken]);
    assert.equal(report.failed, 1);
    assert.equal(report.rows[0]?.got, undefined);
    assert.match(report.rows[0]?.reason ?? '', /判定链抛异常/);
  });
});
