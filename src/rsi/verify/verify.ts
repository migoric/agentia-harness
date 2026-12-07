import type { ModelClient } from '@migor/agentia';
import type { AssetSet } from '../../assets/types.js';
import { findAsset } from '../../assets/types.js';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { type GateOptions, gate } from '../../evals/gate/gate.js';
import { flakyCases } from '../../evals/report/history.js';
import { pickTuning, runSuite, type SuiteTuning } from '../../evals/run/run.js';
import type { CaseResult, EvalReport, SkipReason } from '../../evals/types.js';
import type { CaseRunner } from '../../run/case-runner.js';
import { unpricedHint } from '../../run/probe/endpoint.js';
import { menuOf } from '../propose/knob-add.js';
import { knobBlocked } from '../propose/knobs.js';
import { isShrinkPatch } from '../propose/shrink.js';
import type { Proposal, StageHook, VerifyOutcome } from '../types.js';
import { isAblatePatch } from './ablate.js';
import { attributionGain } from './attribution.js';
import { applyPatch } from './patch-apply.js';
import { withStage } from './stage.js';

/**
 * 补丁的应用与渲染在 `patch-apply.ts`（400 行守卫）。这里 re-export 保持调用方的
 * 导入面不变 —— 换文件不该让四个调用点各自改 import，那只会制造一次无谓的改动面。
 */
export { applyPatch, patchedHead, renderFile } from './patch-apply.js';
export type { WorthAcceptingOptions } from './worth.js';
/**
 * 「该不该采纳」的判定搬到了 `worth.ts`（400 行守卫）。re-export 让四个调用方
 * （`loop` / `rounds` / `manual` / 入口）不必改 import —— 换文件不该产生改动面。
 */
export { attributionNoteOf, isWorthAccepting, whyNotWorthAccepting } from './worth.js';

/**
 * 验证 —— RSI 里唯一有否决权的一步。
 *
 * 三个设计要点，每个都在防一种具体的失败：
 *
 * 1. **内存替换，不碰磁盘**。提案先在 `AssetSet` 的副本上生效（只换 body，重算指纹），
 *    跑完评测无论结果如何，源文件一个字都没动。这让「验证失败」是零成本的，
 *    从而敢于大量试错。
 * 2. **乐观锁**：`patch.before` 必须等于当前 body。不等就拒 —— 说明提案是基于旧版
 *    资产算出来的，此时合并会静默覆盖别人（或上一轮 RSI）的改动。
 * 3. **门在外部**：`gate()` 是纯函数、只吃两份报告。RSI 无法通过「改评分器」让自己
 *    通过 —— 评分器不在这条数据流上。
 */
export interface VerifyOptions extends SuiteTuning {
  readonly config: HarnessConfig;
  readonly assets: AssetSet;
  readonly baseline: EvalReport;
  readonly proposal: Proposal;
  /**
   * 远程 stage 钩子：跑之前把候选搬到被测环境，跑完撤台。
   * 本地不传（资产在内存里，`assets: patched` 就够了）。
   */
  readonly stage?: StageHook | undefined;
  /** 远程 runner（`harness eval --remote` 那个）。不传就是本地装配 */
  readonly runner?: CaseRunner | undefined;
  readonly agent?: string | undefined;
  readonly client?: ModelClient | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly gateOptions?: GateOptions | undefined;
  /**
   * 只跑这些用例。RSI 传 train 用例名，`baseline` 也必须是 train 视图 ——
   * 两边口径不一致时，gate 比较的就不是一个东西（见 `evals/split.ts`）。
   */
  readonly only?: readonly string[] | undefined;
  /**
   * 预算的逐条中断点：每要启动下一条用例之前问一次（`rsi --max-cost` 传
   * `() => !spending.exceeded()`）。
   *
   * 只在**用例边界**问，不在采样中间问：一条用例跑一半停下，那半批样本与其它用例
   * 的口径不再一致，报告反而更不能读。跳过的条数进报告的 `skipped`，`gate` 见到
   * 它就判 `incomplete` —— 这一轮「没有结论」，而不是「通过」。
   */
  readonly shouldContinue?: (() => boolean) | undefined;
  /**
   * 「判定已定」的早停：目标用例先跑，一旦**这一轮不可能有任何用例由挂变过**就收工。
   *
   * 缺省**关**。`rsi regress` 与 `rsi accept --from` 也走这个函数，它们要的是
   * 「现在到底怎么样」的完整读数 —— 少跑几条会让回归监测把「没跑」读成「没坏」。
   * 只有自动 RSI 的候选验证会显式打开（那里的结论只有「采纳 / 不采纳」两种）。
   *
   * 它省的不是噪声：`examples/rsi-warehouse` 的 train 集里 4 条用例只有 1 条会失败，
   * 一条必定被拒的提案此前要跑满 4 条才知道结论，现在跑完第 1 条就能收工。
   */
  readonly earlyStop?: boolean | undefined;
}

/**
 * 「这一轮已经不可能有任何用例由挂变过了吗」—— 早停的判据。
 *
 * 三条同时成立才算定论（任何一条不成立都继续跑）：
 *
 * 1. **还没出现「由挂变过」**。出现一条就说明提案真有收益，剩下的必须跑完才知道
 *    有没有回归 —— 那正是门要看的第二件事。
 * 2. **剩下的用例在基线里本来就全过**。它们最多持平，不可能贡献 `fixedCases`
 *    （分子不涨、分母不变，通过率也不可能涨）。
 * 3. 调用方已排除「收益不走通过率」的轮次（消融 / 简化 / 挣扎）—— 那一条在
 *    `verifyProposal` 里判，因为只有它看得见补丁与 kinds。
 *
 * 返回的那句话会进 `skipReason`（`decided`），由门转述成「判定已定，提前收工」——
 * 读报告的人因此不会把它当成预算不够。
 */
function deadEnd(
  seen: readonly CaseResult[],
  baseline: EvalReport,
  only: readonly string[] | undefined,
): string | undefined {
  const before = new Map(baseline.cases.map((c) => [c.name, c]));
  // 基线里没有这条（理论上不会发生）时按「不知道」处理：宁可多跑，不拿缺席当判据
  if (seen.some((r) => r.passed && before.get(r.name)?.passed === false)) return undefined;
  const ran = new Set(seen.map((r) => r.name));
  const rest = (only ?? baseline.cases.map((c) => c.name)).filter((n) => !ran.has(n));
  if (rest.length === 0) return undefined;
  if (!rest.every((n) => before.get(n)?.passed === true)) return undefined;
  return (
    `跑过的 ${ran.size} 条里没有一条由挂变过，而剩下的 ${rest.length} 条在基线里本来就全过` +
    ' —— 这一轮不可能有任何用例由挂变过'
  );
}

export async function verifyProposal(opts: VerifyOptions): Promise<VerifyOutcome> {
  const patched = applyPatch(opts.assets, opts.proposal.patch);
  // 结构旋钮的前置条件在这里判，而不是等跑完：条件不满足时，那一轮的报告
  // **证明不了任何事**，而钱已经花了（`--repeat 3` 的基线+候选是整轮最贵的一步）。
  const target = findAsset(opts.assets, opts.proposal.patch.target);
  if (target === undefined) {
    throw new HarnessError('asset.missing', `补丁指向不存在的资产 "${opts.proposal.patch.target}"`);
  }
  const blocked = knobBlocked(opts.proposal.patch.settings ?? {}, {
    target: opts.proposal.patch.target,
    asset: target,
    baseline: opts.baseline,
    repeat: opts.repeat ?? 1,
    expectMenuChange: opts.proposal.expectMenuChange,
    retiredTools: opts.assets.skills.filter((s) => s.retired).map((s) => s.name),
    modelPriced: (m) => unpricedHint(opts.config, m) === undefined,
    // 「加」的第四条前置要它：名字必须真的存在于这个工程的能力清单里
    menu: menuOf(opts.assets),
  });
  if (blocked !== undefined) throw new HarnessError('rsi.gate_blocked', blocked);
  // 远程：候选必须先写进服务读的那个文件才可能被看见。`withStage` 保证撤台执行，
  // 包括「跑评测抛错」与「预算中止」这两条非常规路径
  // 目标用例先行：基线里没过的那些，最可能变好、也最能早日定论。顺序本身不改结论
  // （只是把最相关的那条排到前面），所以无条件开 —— 没有失败用例时它就是个空数组
  const failing = opts.baseline.cases.filter((c) => !c.passed).map((c) => c.name);
  // 收益不走在「有用例由挂变过」这条路上的轮次不能早停：消融看成本、简化轮看变小、
  // 挣扎类看挣扎分 —— 它们可能在一条用例都不翻转的情况下成立
  const specialRound =
    isAblatePatch(opts.proposal.patch) ||
    opts.proposal.kind === 'struggle' ||
    isShrinkPatch(opts.proposal.patch);
  const earlyStop = opts.earlyStop === true && !specialRound;
  // 预算与「判定已定」是两个独立的中断源，谁先发生谁就是原因 —— 所以这里只维护
  // 「判定有没有定下」，两个源在 `shouldContinue` 里合成一个布尔，`skipReason`
  // 取惰性值（传固定值会把「判定已定」写成「预算耗尽」）
  const budgetAllows = opts.shouldContinue ?? (() => true);
  let decided: string | undefined;
  const seen: CaseResult[] = [];
  const candidate = await withStage(opts.stage, { proposal: opts.proposal, patched }, () =>
    runSuite({
      config: opts.config,
      assets: patched,
      ...(opts.runner !== undefined ? { runner: opts.runner } : {}),
      ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
      ...(opts.client !== undefined ? { client: opts.client } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      // 与基线**同一套**调优：否则门比较的不是同一个东西
      ...pickTuning(opts),
      ...(opts.only !== undefined ? { only: opts.only } : {}),
      ...(failing.length > 0 ? { order: failing } : {}),
      shouldContinue: () => decided === undefined && budgetAllows(),
      ...(earlyStop
        ? {
            onCase: (r: CaseResult) => {
              seen.push(r);
              if (decided === undefined) decided = deadEnd(seen, opts.baseline, opts.only);
            },
            skipReason: (): SkipReason => (decided === undefined ? 'budget' : 'decided'),
          }
        : {}),
    }),
  );
  return {
    proposal: opts.proposal,
    baseline: opts.baseline,
    candidate,
    gate: gate(opts.baseline, candidate, {
      ...opts.gateOptions,
      // 抖动名单由 verify 自己读，而不是从 CLI 一路透传：这条路径有四个调用方
      // （`rsi` / `rounds` / `rsi accept` / 回归检查），漏传一处的症状是「有时认抖动、
      // 有时不认」—— 而那是一种最难查的不一致（同一份提案两处结论不同）
      flaky: opts.gateOptions?.flaky ?? flakyCases(opts.config),
    }),
    // 只在**基线有失败**时算：没有失败就没有可归因的东西，而这条读数存在的全部
    // 意义是「下一轮能定位到哪一句」。纯函数、零 token，所以不必让它成为一个开关
    // —— 该记下的事实不该因为没人打开 flag 就丢掉
    ...(opts.baseline.cases.some((c) => !c.passed)
      ? {
          attribution: attributionGain({
            baseline: opts.baseline,
            baselineAssets: opts.assets,
            candidate,
            candidateAssets: patched,
          }),
        }
      : {}),
  };
}
