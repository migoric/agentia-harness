import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HarnessError } from '../../src/errors.ts';
import { manifestFor, unverifiedOf, validateManifest } from '../../src/rsi/record/manifest.ts';
import type { FailureMode } from '../../src/rsi/types.ts';

/**
 * manifestFacts —— 「这次绿灯证明不了什么」由编排层喂给提案器，不是提案器自己猜。
 *
 * 被守住的几件事：
 * - 每个缺口一条明确文案：没留出集 / 单次采样 / 成本未定价；加上永远在的「断言只覆盖写了的属性」；
 * - 缺口消失（有留出集、repeat>1、成本已定价）⇒ 对应条目消失，只剩永远在的那条；
 * - 没给 facts ⇒ 清单不带 unverified 键（不知道 ≠ 没有缺口）；
 * - 手写清单的 unverified 必须是非空字符串数组，但可以空（作者确认验证范围没有缺口）。
 */

const mode: FailureMode = {
  id: 'wrong_answer:abc',
  kind: 'wrong_answer',
  signature: '正文缺少内容',
  count: 1,
  cases: ['a'],
  samples: [],
  targets: [],
};

describe('unverifiedOf：每个缺口一条明确文案', () => {
  it('三个缺口全在 ⇒ 三条 + 永远在的断言条', () => {
    assert.deepEqual(unverifiedOf({ holdout: false, repeat: 1, costKnown: false }), [
      '没有留出集：对新用例的泛化性未验证',
      '单次采样：通过率变化未做显著性检验（--repeat）',
      '成本未定价：成本门未生效，「没变贵」没有依据',
      '断言只覆盖 eval 里写了的属性：没写断言的行为未验证',
    ]);
  });

  it('缺口补上了 ⇒ 对应条目消失，断言条永远在', () => {
    assert.deepEqual(unverifiedOf({ holdout: true, repeat: 3, costKnown: true }), [
      '断言只覆盖 eval 里写了的属性：没写断言的行为未验证',
    ]);
  });
});

describe('manifestFor：unverified 进清单，但只在他给了 facts 的时候', () => {
  it('带 facts ⇒ 清单带 unverified', () => {
    const m = manifestFor(mode, 'agent:main', { holdout: false, repeat: 1, costKnown: false });
    assert.equal(m.unverified?.length, 4);
  });

  it('不带 facts ⇒ 没有 unverified 键（不知道 ≠ 没有缺口）', () => {
    assert.ok(!('unverified' in manifestFor(mode, 'agent:main')));
  });

  it('挣扎模式的假设与预测按「过程费劲」措辞，不说「从失败转为通过」', () => {
    const s: FailureMode = { ...mode, kind: 'struggle', signature: '过程挣扎：重复调用' };
    const m = manifestFor(s, 'skill:s');
    assert.match(m.hypothesis, /断言通过但过程费劲/);
    assert.match(m.prediction, /挣扎读数应下降，且通过率不降/);
    assert.match(m.risk, /回归门与留出集验证兜底/);
  });
});

describe('validateManifest：手写清单的 unverified 也要过形状校验', () => {
  const good = { evidence: ['case:a'], hypothesis: 'h', prediction: 'p', risk: 'r' };

  it('空数组放行（作者确认验证范围没有缺口）', () => {
    assert.deepEqual(validateManifest({ ...good, unverified: [] }, 'x').unverified, []);
  });

  it('非字符串数组 / 空字符串条目 ⇒ config.invalid', () => {
    for (const bad of ['是字符串', [42], ['']]) {
      assert.throws(
        () => validateManifest({ ...good, unverified: bad }, 'x'),
        (e) =>
          e instanceof HarnessError &&
          e.code === 'config.invalid' &&
          /unverified 应是字符串数组/.test(e.message),
      );
    }
  });
});
