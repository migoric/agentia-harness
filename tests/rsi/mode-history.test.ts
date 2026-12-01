import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { recurringModes, recurringNote } from '../../src/rsi/detect/mode-history.ts';
import type { CycleRecord } from '../../src/rsi/record/cycles.ts';
import type { FailureMode } from '../../src/rsi/types.ts';

/**
 * 跨轮失败模式聚合（C5）。
 *
 * 这一块唯一的风险是**把历史读错**：报早了（一次也算连续）会变成噪音，报没了
 * （被一条老记录截断）等于这个功能不存在。所以边界全在这里钉住：绿过的轮次要截断、
 * 老记录不截断也不计入、只看最后一轮里仍然存在的模式。
 */

function mode(id: string, cases: readonly string[] = ['bill01']): FailureMode {
  return {
    id,
    kind: 'omission',
    signature: `签名 ${id}`,
    count: cases.length,
    cases,
    samples: [],
    targets: [],
  };
}

function cycle(cycleId: string, modes: readonly FailureMode[] | undefined): CycleRecord {
  return {
    path: `/x/${cycleId}.json`,
    schemaVersion: 3,
    cycleId,
    at: undefined,
    timeMs: Number(cycleId.replace(/\D/g, '')) || 0,
    dryRun: false,
    verified: [],
    accepted: [],
    ...(modes === undefined ? {} : { modes }),
  };
}

describe('跨轮失败模式：连续才算', () => {
  it('连续两轮同一个签名 ⇒ 报 2 轮，用例去重', () => {
    const r = recurringModes([
      cycle('c1', [mode('omission:aaa', ['bill01', 'bill02'])]),
      cycle('c2', [mode('omission:aaa', ['bill02', 'bill03'])]),
    ]);
    assert.equal(r.length, 1);
    assert.equal(r[0]?.rounds, 2);
    assert.equal(r[0]?.id, 'omission:aaa');
    assert.deepEqual(r[0]?.cases, ['bill02', 'bill03', 'bill01'], '新的在前、重复的不重复列');
    assert.deepEqual(r[0]?.cycleIds, ['c2', 'c1'], '新的在前');
  });

  it('只有一轮 ⇒ 不报（一次是偶然）', () => {
    assert.deepEqual(recurringModes([cycle('c1', [mode('omission:aaa')])]), []);
  });

  it('中间有一轮绿过（modes: []）⇒ 断开，不报', () => {
    const r = recurringModes([
      cycle('c1', [mode('omission:aaa')]),
      cycle('c2', []),
      cycle('c3', [mode('omission:aaa')]),
    ]);
    assert.deepEqual(r, [], '连续 = 中间没有全绿的轮次');
  });

  it('中间夹着老记录（没有 modes 字段）⇒ 不截断，继续往前数', () => {
    const r = recurringModes([
      cycle('c1', [mode('omission:aaa')]),
      cycle('c2', undefined),
      cycle('c3', [mode('omission:aaa')]),
    ]);
    assert.equal(r[0]?.rounds, 2, '「不知道」不等于「修好了」');
    assert.deepEqual(r[0]?.cycleIds, ['c3', 'c1']);
  });

  it('最后一轮没有这个模式 ⇒ 不报（它已经不在了）', () => {
    const r = recurringModes([
      cycle('c1', [mode('omission:aaa')]),
      cycle('c2', [mode('wrong_answer:bbb')]),
    ]);
    assert.deepEqual(r, []);
  });

  it('轮数多的排在前面', () => {
    const r = recurringModes([
      cycle('c1', [mode('omission:aaa')]),
      cycle('c2', [mode('omission:aaa'), mode('tool_misuse:bbb')]),
      cycle('c3', [mode('omission:aaa'), mode('tool_misuse:bbb')]),
    ]);
    assert.deepEqual(
      r.map((m) => [m.id, m.rounds]),
      [
        ['omission:aaa', 3],
        ['tool_misuse:bbb', 2],
      ],
    );
  });
});

describe('建议的措辞', () => {
  it('说清「只是建议」并给出可执行的下一步命令', () => {
    const note = recurringNote(
      recurringModes([cycle('c1', [mode('omission:aaa')]), cycle('c2', [mode('omission:aaa')])]),
    );
    assert.match(note, /只是建议/);
    assert.match(note, /2 轮：omission:aaa/);
    assert.match(note, /rsi case draft --mode omission:aaa/);
  });

  it('没有可报的就一个字也不打', () => {
    assert.equal(recurringNote([]), '');
  });
});
