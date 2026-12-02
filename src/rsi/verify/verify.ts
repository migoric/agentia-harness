import { readFileSync } from 'node:fs';
import type { ModelClient } from '@migor/agentia';
import type { AssetSet } from '../../assets/types.js';
import { findAsset } from '../../assets/types.js';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { type GateOptions, gate } from '../../evals/gate/gate.js';
import { significance } from '../../evals/gate/significance.js';
import { flakyCases } from '../../evals/report/history.js';
import { noisyRouteNote, routeDropNote } from '../../evals/report/route-slices.js';
import { pickTuning, runSuite, type SuiteTuning } from '../../evals/run/run.js';
import type { EvalReport } from '../../evals/types.js';
import type { CaseRunner } from '../../run/case-runner.js';
import { unpricedHint } from '../../run/probe/endpoint.js';
import { menuOf } from '../propose/knob-add.js';
import { knobBlocked, knobUnconfirmed, MAX_KNOB_LEVEL } from '../propose/knobs.js';
import { isShrinkPatch } from '../propose/shrink.js';
import type { FailureMode, Proposal, StageHook, VerifyOutcome } from '../types.js';
import { ablateVerdict, isAblatePatch } from './ablate.js';
import { applyPatch } from './patch-apply.js';
import { withStage } from './stage.js';
import { struggleImproved } from './struggle.js';

/**
 * 补丁的应用与渲染在 `patch-apply.ts`（400 行守卫）。这里 re-export 保持调用方的
 * 导入面不变 —— 换文件不该让四个调用点各自改 import，那只会制造一次无谓的改动面。
 */
export { applyPatch, patchedHead, renderFile } from './patch-apply.js';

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
}

/** `isWorthAccepting` 的调用参数 —— 只有「这一轮的目标是什么」一个维度 */
export interface WorthAcceptingOptions {
  /**
   * 本轮是**简化轮**（净简化配额触发）。
   *
   * 存在的理由：简化轮想要的恰恰是「通过率不变、但资产更小」—— 而这在平时是
   * 明确不采纳的（"没有用例变好"）。不开口子的话，配额一旦触发就再也采纳不了任何
   * 东西：它会把闭环锁死在"必须修好一条用例"上，而这一轮的任务本来就不是修用例。
   *
   * 口子开得很窄：仍要过门（含留出集），且补丁必须**确实更小**
   * （`isShrinkPatch`）。不是"简化轮里什么都算数"。
   */
  readonly shrink?: boolean | undefined;
  /** 净减少下限（与 `shrinkState` 的 policy 同一个数，别两处各写一份） */
  readonly minReduction?: number | undefined;
  /** 这条提案针对的失败模式 —— 挣扎类提案的采纳判据要读它的用例（其它类型不看） */
  readonly mode?: FailureMode | undefined;
  /** 消融：成本至少要降多少（缺省 `DEFAULT_ABLATE_GAIN`） */
  readonly ablateMinGain?: number | undefined;
}

/**
 * 门放行之后还要问一句：**有没有用例真的变好？**
 *
 * `gate.ok` 只保证「没退步」：通过率不变、成本没涨时它也返回 true（reason 是
 * 「无变化」）。把它当采纳许可，git 历史会被一堆「改了提示词但没任何用例变好」的
 * no-op 污染 —— 下一轮再也分不清哪次改动真正起作用。
 *
 * 自动 RSI 与手写提案共用这一条：提案**来源**可以是人或模型，采纳标准不能变。
 * 唯一的例外是简化轮（见 `WorthAcceptingOptions.shrink`），而它换来的是「更小」，
 * 一个同样可机械核对、且平时拿不到的结果。
 */
export function isWorthAccepting(
  outcome: VerifyOutcome,
  opts: WorthAcceptingOptions = {},
): boolean {
  return whyNotWorthAccepting(outcome, opts) === undefined;
}

/**
 * `isWorthAccepting` 的**带理由**版本 —— 拒绝时说清是哪一条没兑现。
 * 返回 `undefined` = 值得采纳。编排层用它写 `rejected[].reason`，否则挣扎/消融提案
 * 被拒时只会看到「没有任何用例变好」，而那恰恰不是它们被拒的原因。
 *
 * 四条可机械核对的「收益」，命中任一即可（顺序 = 优先级）：
 * 1. 有用例由挂变过 / 通过率涨（常规）；
 * 2. 挣扎类：模式里每条用例的挣扎分不变差、总分严格下降；
 * 3. 消融：无回归且成本（或 token 代理）至少降 `ablateMinGain`；
 * 4. 简化轮：补丁确实变小。
 */
export function whyNotWorthAccepting(
  outcome: VerifyOutcome,
  opts: WorthAcceptingOptions = {},
): string | undefined {
  if (!outcome.gate.ok) return outcome.gate.reason;
  // 留出集用默认门：train 涨分但留出集退步，是过拟合最典型的形状，必须拒
  if (outcome.holdout !== undefined && !outcome.holdout.gate.ok) {
    return `留出集未通过：${outcome.holdout.gate.reason}`;
  }
  // 路由不塌缩（判据 27）：通过率涨了、但路由准确率掉了同样不采纳。
  // 典型形状是「所有请求都被派给同一个 agent」—— 通过率可能微涨（那个 agent 确实
  // 也能答），而意图层与成本模型同时失效，单一 passRate 看不出来。
  //
  // 分片先判：一条路由掉了、另一条涨了，总额可能持平甚至更高 —— 那是**流量转移**，
  // 而它对被抢的那个 agent 是硬损失。只报全局就永远看不见这件事。
  //
  // **只认没有采样分歧的下降**（H-1）：路由本身也会抖（意图层是 LLM 派单），
  // 把「这次采样派歪了」当判决，就是拿噪声否决一条正确修复。有分歧的下降单独
  // 记一句，进 reason 但不参与否决 —— 与 `case_regression_flaky` 同一条纪律。
  const routeNote = routeDropNote(outcome.baseline.routeSlices, outcome.candidate.routeSlices);
  if (routeNote !== undefined) return routeNote;
  const noisy = noisyRouteNote(outcome.baseline.routeSlices, outcome.candidate.routeSlices);
  const rb = outcome.baseline.routeAccuracy;
  const rc = outcome.candidate.routeAccuracy;
  // 全局读数同样受分歧影响，而且**两侧都算**（B-1）：
  // - 候选侧有分歧 ⇒ 这次的「下降」可能只是采样派歪了；
  // - **基线侧有分歧** ⇒ 分母那个数本身是保守口径低估过的，拿它当分子比较，
  //   连「到底降没降」都说不清。此前只看候选侧，于是基线抖过一轮、候选恰好干净时，
  //   `rc < rb` 反而**更容易**成立 —— 噪声把真实下降掩盖掉，是「放过」方向，
  //   与「宁可错拒」正好相反。
  const noise = routeNoise(outcome.baseline.routeSlices, outcome.candidate.routeSlices);
  let unjudgeable: string | undefined;
  if (rb !== undefined && rc !== undefined && rc < rb) {
    if (noise === undefined) return withNoise('路由准确率下降', noisy);
    unjudgeable = `路由读数不可判（${noise}）`;
  }
  // 拒绝理由只挂一次注：有分歧的下降 + 这一轮路由不可判，两件事都说
  const note =
    [noisy, unjudgeable].filter((x): x is string => x !== undefined).join('；') || undefined;
  // 结构改动声明的效果**必须真的发生**：说「工具表会变」却两份菜单签名一模一样，
  // 说明这一轮的通过率差跟那次删除无关 —— 采纳它会把噪声写进账本。
  const unconfirmed = knobUnconfirmed(
    outcome.proposal.patch.settings ?? {},
    outcome.baseline,
    outcome.candidate,
  );
  if (unconfirmed !== undefined) return withNoise(unconfirmed, note);
  if (outcome.gate.fixedCases.length > 0) return undefined;
  if (outcome.gate.passRateDelta > 0) {
    /*
     * 「通过率涨了」不等于「修好了」：`--repeat 3` 下 15 个采样里多过一次就是 +6.7pt，
     * 那完全可以只是抽样波动。2026-12-02 在 `examples/rsi-ledger` 上连采纳两条这样的
     * 提案（都没有任何用例由挂变过），事后 `case draft` 的红绿双跑把它们揭穿了：
     * 修复后的绿跑 0/6，原断言照样挂。
     *
     * 与下降侧对称：那边「不显著就不否决」，这边「不显著就不算收益」。判据是同一个
     * 双比例 z 检验，只是方向相反。
     */
    const sig = significance(outcome.baseline, outcome.candidate);
    const proven = sig !== undefined && !sig.underpowered && sig.z >= 1.645;
    if (!proven) {
      const detail =
        sig === undefined
          ? '两边采样数不一致或缺失'
          : `${sig.baseRate} → ${sig.candRate}，z=${sig.z.toFixed(2)}（需 ≥ 1.645）`;
      return withNoise(
        `通过率涨了 ${(outcome.gate.passRateDelta * 100).toFixed(1)}pt，但没有任何用例由挂变过，` +
          `而且这个涨幅撑不起结论（${detail}）—— 加大 --repeat 再判，别把一次抽样波动写进账本`,
        note,
      );
    }
    return undefined;
  }
  if (isAblatePatch(outcome.proposal.patch)) {
    const v = ablateVerdict(outcome, opts.ablateMinGain);
    return v.ok ? undefined : withNoise(v.reason, note);
  }
  if (opts.mode?.kind === 'struggle') {
    return struggleImproved(outcome, opts.mode)
      ? undefined
      : withNoise('挣扎读数没有下降（每条用例都不变差、且总分严格下降才算收益）', note);
  }
  // 平时「只变小、没变好」不值得落盘（会污染 git 历史）；简化轮例外 ——
  // 那一轮的目标就是变小，而变小本身是**可机械核对**的收益
  if (opts.shrink === true && isShrinkPatch(outcome.proposal.patch, opts.minReduction)) {
    return undefined;
  }
  return withNoise('没有任何用例变好（仅"没变差"，不值得改动资产）', note);
}

/** 把「有分歧的下降」挂到拒绝理由后面：不是拒绝原因，而是这次读数为何不可判 */
function withNoise(reason: string, noisy: string | undefined): string {
  return noisy === undefined ? reason : `${reason}；另注：${noisy}`;
}

/**
 * 两侧各有几条路由带采样分歧。
 *
 * **基线侧也要数**（B-1）：分片判据（`routeDrops` / `noisyRouteDrops`）早就两边都看，
 * 但全局那条 `routeAccuracy` 的比较此前只看候选侧 —— 于是「基线抖过一次、候选恰好干净」
 * 这种组合会把一个不可判的读数当成确定下降（或确定没下降）。两个方向的错都要避免，
 * 所以这里返回的是**两侧的事实**，由调用方决定「不判」而不是「判成没下降」。
 */
function routeNoise(
  before: readonly { disagreement?: number | undefined }[] | undefined,
  after: readonly { disagreement?: number | undefined }[] | undefined,
): string | undefined {
  const count = (list: readonly { disagreement?: number | undefined }[] | undefined): number =>
    (list ?? []).filter((s) => (s.disagreement ?? 0) > 0).length;
  const b = count(before);
  const a = count(after);
  if (b === 0 && a === 0) return undefined;
  const side = (n: number, name: string): string =>
    n === 0 ? `${name}无分歧` : `${name}有 ${n} 条分歧`;
  return `${side(b, '基线')}、${side(a, '候选')}`;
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
      ...(opts.shouldContinue !== undefined ? { shouldContinue: opts.shouldContinue } : {}),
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
  };
}
