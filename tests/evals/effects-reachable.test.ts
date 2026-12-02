/**
 * 「断言的路径有没有人写」—— 死用例的预检。
 *
 * 世界只由工具桩的 `effects` 改。一条 `expect_effects` 若指向没有任何桩能写的路径，
 * 它**永远不会通过**；而它不会「明显报错」，只会稳定地红、稳定地被归因成 `omission`，
 * 于是 RSI 每一轮都去提案改资产，永不收敛。
 *
 * 2026-12-02 第五个陌生工程（`examples/rsi-subscription`）就是这么踩上的：`sub02` 的
 * seed 写 `status=overdue`、断言 `status=active`，而三个桩里没有一个会写 `active`。
 * 它烧掉两轮提案，最后靠采纳判据「没有任何用例变好」兜住 —— 判据没错，但那两轮的钱
 * 本不必花。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { discoverAssets } from '../../src/assets/discover.ts';
import { loadEvalCases } from '../../src/evals/case/load.ts';
import { assertEffectsReachable } from '../../src/evals/run/run.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** 一个只有「能写 status 的工具」的最小工程 */
function project(
  toolEffects: readonly Record<string, string>[],
  assertions: readonly string[],
): { dir: string; stubs: ReturnType<typeof discoverAssets>['stubs'] } {
  const root = mkdtempSync(join(tmpdir(), 'harness-reach-'));
  const w = (rel: string, text: string): void => {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, text, 'utf8');
  };
  w('agents/main.md', '---\nname: main\nversion: 1\ndescription: 测\n---\n你负责处理。\n');
  for (const [i, effect] of toolEffects.entries()) {
    w(
      `tools/t${i}.json`,
      JSON.stringify({
        name: `t${i}`,
        description: '写状态',
        input: { id: 'string' },
        returns: 'ok',
        effects: [effect],
      }),
    );
  }
  assertions.forEach((text, i) => {
    w(`evals/c${i}.md`, text);
  });
  const assets = discoverAssets({
    skills: join(root, 'skills'),
    agents: join(root, 'agents'),
    tools: join(root, 'tools'),
  });
  return { dir: join(root, 'evals'), stubs: assets.stubs };
}

describe('assertEffectsReachable：写不到的路径 = 永远红的用例', () => {
  it('桩能写这个路径 ⇒ 放行（模板里的 {{args.x}} 当通配段）', () => {
    const { dir, stubs } = project(
      [{ set: 'subs.{{args.id}}.status', to: 'suspended' }],
      [
        '---\nname: c0\nseed: [subs.S-1.status=active]\nexpect_effects: [subs.S-1.status=suspended]\n---\n停掉它。\n',
      ],
    );
    assert.doesNotThrow(() => assertEffectsReachable(loadEvalCases(dir), stubs ?? []));
  });

  it('没有任何桩能写 ⇒ 拒，并说清「这条永远不会通过」', () => {
    // rsi-subscription 的原样：seed 是 overdue，断言 active，而桩只会写 suspended
    const { dir, stubs } = project(
      [{ set: 'subs.{{args.id}}.status', to: 'suspended' }],
      [
        '---\nname: c0\nseed: [subs.S-1.status=overdue]\nexpect_effects: [subs.S-1.status=active]\n---\n处理一下。\n',
      ],
    );
    assert.throws(
      () => assertEffectsReachable(loadEvalCases(dir), stubs ?? []),
      (e: Error) => {
        assert.match(e.message, /永远不会通过/);
        assert.match(e.message, /subs\.S-1\.status=active/);
        return true;
      },
    );
  });

  it('期望值就是 seed 的值 ⇒ 放行（那是「不许变成别的」，不是「要变成它」）', () => {
    const { dir, stubs } = project(
      [{ set: 'subs.{{args.id}}.status', to: 'suspended' }],
      [
        '---\nname: c0\nseed: [subs.S-1.status=active]\nexpect_effects: [subs.S-1.status=active]\n---\n别动它。\n',
      ],
    );
    assert.doesNotThrow(() => assertEffectsReachable(loadEvalCases(dir), stubs ?? []));
  });

  it('段数必须一致：写得到 subs.*.status，不等于写得到 subs.*.billing.status', () => {
    const { dir, stubs } = project(
      [{ set: 'subs.{{args.id}}.status', to: 'x' }],
      [
        '---\nname: c0\nseed: [subs.S-1.billing.status=a]\nexpect_effects: [subs.S-1.billing.status=b]\n---\n改。\n',
      ],
    );
    assert.throws(() => assertEffectsReachable(loadEvalCases(dir), stubs ?? []));
  });
});

describe('仓库里的示例工程都过得了这道预检', () => {
  for (const name of [
    'rsi-blank',
    'rsi-complex',
    'rsi-knobs',
    'rsi-ledger',
    'rsi-relay',
    'rsi-warehouse',
    'rsi-subscription',
  ]) {
    it(name, () => {
      const root = join(ROOT, 'examples', name);
      const assets = discoverAssets({
        skills: join(root, 'skills'),
        agents: join(root, 'agents'),
        tools: join(root, 'tools'),
      });
      assertEffectsReachable(loadEvalCases(join(root, 'evals')), assets.stubs ?? []);
    });
  }
});
