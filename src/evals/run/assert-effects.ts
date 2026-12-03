import type { ToolStubAsset } from '../../assets/tool-stub.js';
import { HarnessError } from '../../errors.js';
import type { EvalCase } from '../types.js';

/**
 * 「这些副作用断言**验得了吗**」—— 在开跑之前回答，而不是让它跑成一片红。
 *
 * 从 `run.ts` 搬出来（单文件 400 行守卫）。搬得动的原因是它与「怎么跑」正交：
 * 这里读的是**声明**（用例写了 `expect_effects`、桩写了哪些 `effects`），
 * 一次模型调用都不发生。放在 `runSuite` 里时，它是那个函数最长的前置分支，
 * 而它要防的失败与「跑」无关 —— 是配置错。
 */

/**
 * 声明了 `expect_effects` 的用例，能不能真的被验证。
 *
 * 在**跑之前**炸，而不是让它跑成一片红：两种失败有完全不同的下一步 ——
 * 「远程模式验不了副作用」该做的是加 `--remote-world`（或改用本地跑、去掉这条断言）；
 * 「没配工具桩」该做的是写 `tools/*.json`。让它们长成「12 条用例全挂」，人只会去改提示词。
 *
 * 远程这一侧判的是**声明**而不是「跑一次看看」：能力位来自 `--remote-world`，
 * 而服务的实际行为只有协议能保证 —— 声明了却没报，会在**每一条**用例上如实判失败
 * （见 `check`），不会变成静默跳过。
 */
export function assertEffectsVerifiable(
  cases: readonly EvalCase[],
  stubs: readonly ToolStubAsset[],
  where: { readonly local: boolean; readonly remoteReportsWorld: boolean },
): void {
  const wants = cases.filter((c) => (c.expect.effects?.length ?? 0) > 0);
  if (wants.length === 0) return;
  const names = wants.map((c) => c.name).join(', ');
  if (!where.local) {
    if (where.remoteReportsWorld) return;
    throw new HarnessError(
      'eval.invalid',
      `${names} 声明了 expect_effects，但这一轮跑在远程服务上，且没有声明对方会返回世界快照 —— ` +
        '远程不报外部状态时，副作用无法验证。给 eval 加 --remote-world（服务端需在 A2A ' +
        'metadata 里带 world，见 docs/evals.md），或改用本地评测、去掉这几条断言',
    );
  }
  if (stubs.length === 0) {
    throw new HarnessError(
      'eval.invalid',
      `${names} 声明了 expect_effects，但工程里没有工具桩（tools/*.json）—— ` +
        '没有桩就没有外部状态可断言。先写一个桩，或把断言改成 expect_tool_args',
    );
  }
  assertEffectsReachable(wants, stubs);
}

/**
 * 断言的路径**有没有人写**。
 *
 * 一条 `expect_effects: subs.X.status=active`，如果没有任何桩的 `effects` 能写出
 * **这个值**，那这条用例**永远不会通过** —— 世界只由桩改。它比「断言写错」更糟：
 * 断言写错至少红一次就能被人看到；这一种会稳定地红、稳定地被归因成 `omission`，
 * 然后 RSI 每一轮都去提案改资产，永不收敛。
 *
 * 判到**值**而不只是路径：能写 `subs.X.status`、但只会写成 `suspended` 的桩，
 * 对「期望 active」这件事等于没写。`to` 里带插值（`{{args.amount}}`）时才算「什么都
 * 可能写」—— 那一种是正当的，不能因为读不出静态值就拒。
 *
 * 真机依据（2026-12-02 第五个陌生工程）：一条用例的 seed 写 `status=overdue`、
 * 断言 `status=active`，而三个桩里没有任何一个会写 `active`。它烧了两轮提案，第二轮
 * 的改动被采纳判据以「没有任何用例变好」拒掉 —— 判据没错，但那两轮的钱本不必花。
 *
 * 一个例外：**期望值就是 seed 的值**。那不是「要变成它」，而是「不许变成别的」，
 * 桩写不写得到都不影响，正当。
 */
export function assertEffectsReachable(
  wants: readonly EvalCase[],
  stubs: readonly ToolStubAsset[],
): void {
  const writes = stubs.flatMap((stub) =>
    stub.effects.flatMap((e) => {
      // `advance` 推的是 `clock.now`：值由当前时刻算出来，不可能静态比对，按「什么值都
      // 可能」处理。漏了这一条，所有「T+1 到账」类用例都会被误判成死用例
      if (e.kind === 'advance') return [{ pattern: /^clock\.now$/, to: '{{advance}}' }];
      return [{ pattern: pathPattern(e.set), to: e.to }];
    }),
  );
  const dead: string[] = [];
  for (const c of wants) {
    for (const want of c.expect.effects ?? []) {
      const value = String(want.value);
      const reached = writes.some(
        (w) => w.pattern.test(want.path) && (w.to.includes('{{') || String(w.to) === value),
      );
      if (reached) continue;
      const seeded = c.seed?.find((a) => a.path === want.path)?.value;
      if (seeded !== undefined && String(seeded) === value) continue;
      dead.push(`${c.name}: ${want.path}=${value}`);
    }
  }
  if (dead.length === 0) return;
  const can = stubs
    .flatMap((s) => s.effects.flatMap((e) => (e.kind === 'set' ? [e.set] : [])))
    .join('、');
  throw new HarnessError(
    'eval.invalid',
    `${dead.join('；')} —— 没有任何工具桩能写出这些值（现在能写的是：${can}）。` +
      '世界只由桩改，这条用例永远不会通过，RSI 会一直为它提案。' +
      '要么把 seed 设成期望值（那就成了「不许变」的断言），要么补一个能写它的桩',
  );
}

/** `orders.{{args.sku}}.qty` → `/^orders\.[^.]+\.qty$/`；模板里的段数必须一致 */
function pathPattern(template: string): RegExp {
  const parts = template
    .split(/\{\{[^}]*\}\}/)
    .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${parts.join('[^.]+')}$`);
}
