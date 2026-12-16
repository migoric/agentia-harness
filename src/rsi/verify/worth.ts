/**
 * 「这次改动值不值得落盘」—— 门之后的第二问。
 *
 * 从 `verify.ts` 拆出来，是因为它是**另一件事**：那个文件回答「候选跑得怎么样」，
 * 这个文件回答「跑成这样的东西该不该写进资产」。两者的读者也不同 —— 前者是调试
 * 验证链路的人，后者是想知道「为什么这条被拒了」的人。
 *
 * 拆的直接原因是单文件 400 行守卫（加完可归因率之后从 384 涨到 443）。但边界本身
 * 是清楚的：这里**一行都不跑评测**，只吃 `VerifyOutcome`。
 */

import { casesFor, pt } from '../../evals/gate/power.js';
import { significance, significanceLabel } from '../../evals/gate/significance.js';
import { noisyRouteNote, routeDropNote } from '../../evals/report/route-slices.js';
import type { EvalReport } from '../../evals/types.js';
import { knobUnconfirmed } from '../propose/knobs.js';
import { isShrinkPatch } from '../propose/shrink.js';
import type { FailureMode, VerifyOutcome } from '../types.js';
import { ablateVerdict, isAblatePatch } from './ablate.js';
import { struggleImproved } from './struggle.js';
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
 * 五条可机械核对的「收益」，命中任一即可（顺序 = 优先级）：
 * 1. 有用例由挂变过 / 通过率涨（常规）；
 * 2. 挣扎类：模式里每条用例的挣扎分不变差、总分严格下降；
 * 3. 消融：无回归且成本（或 token 代理）至少降 `ablateMinGain`；
 * 4. 简化轮：补丁确实变小；
 * 5. 可诊断性：同一批仍失败的用例里，由「归因定位不到」变「定位得到」，反向为零。
 *    它排最后，因为它换来的不是「更好用」，是「下一轮能修」—— 而这条唯一的价值
 *    在于它是**可复核的**：涨了哪几条、涨在哪个引用行，都写在 `reason` 里。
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
  /*
   * 第五条收益：**可诊断性**（见 `attribution.ts`）。
   *
   * 它排在这里是有讲究的：上面四条全都要「这一轮就兑现」，而这一类改动恰恰一条
   * 用例都不修 —— 它只让下一轮能指出病根在哪一句。2026-12-06 `rsi-triage` 上
   * 真金白银买到的教训是：归因定位不到时，第一提案会按 `omission` 硬规则去改主
   * agent，白烧一轮评测（+0.0pt，token +11.8%），靠 alternate 才摸回该改的子 agent。
   *
   * 口子开得极窄，三条同时成立才算（判据在 `attributionGain`，那里也写清了
   * 「补丁自己写了一句新的错」这个洞怎么被堵住）：
   * 1. 只在**两次都失败**的同一批用例上比；
   * 2. 由「定位不到」变「定位到」的条数 > 0，反向一条都没有；
   * 3. 引用行必须是候选正文里**原本就有**的那一行（新写的句子不认）。
   *
   * 也不与「通过率涨了但不显著」抢道：那一条在下面先判 —— 两条依据同时成立时，
   * 先按「涨了但撑不起结论」拒绝，理由是那个说法更接近事实（涨幅是真的，只是
   * 没有说服力），而一条改动的价值不该靠一个测不准的位移来代言。
   */
  if (outcome.attribution?.ok === true && outcome.gate.passRateDelta === 0) {
    return undefined;
  }
  if (outcome.gate.passRateDelta > 0) {
    /*
     * 「通过率涨了」不等于「修好了」：`--repeat 3` 下 15 个采样里多过一次就是 +6.7pt，
     * 那完全可以只是抽样波动。2026-12-02 在 `examples/rsi-ledger` 上连采纳两条这样的
     * 提案（都没有任何用例由挂变过），事后 `case draft` 的红绿双跑把它们揭穿了：
     * 修复后的绿跑 0/6，原断言照样挂。
     *
     * 与下降侧对称：那边「不显著就不否决」，这边「不显著就不算收益」。判据是同一个
     * 精确检验，只是方向相反 —— 而且**必须**是同一种检验：拿近似值判收益、拿精确值
     * 判退步，会在 0/3 → 2/3 这种格子上出现「上涨显著、下降不显著」的自相矛盾读数。
     */
    const sig = significance(outcome.baseline, outcome.candidate);
    if (sig === undefined || !sig.improved) {
      const delta = outcome.gate.passRateDelta;
      // 这里不再写「加大 --repeat」：那买的是测量精度，不是覆盖。评审 §1.3 的结论是
      // N（用例数）与 R（采样数）对 se 的贡献完全对称，而只有 N 扩大泛化范围 ——
      // 一句「加采样」会把人的下一步引到「同一条用例多跑几次」，那既贵又更容易过拟合。
      const detail =
        sig === undefined
          ? '两边采样数不一致或缺失'
          : `${sig.baseRate} → ${sig.candRate}，${significanceLabel(sig)} p=${sig.decisionP.toFixed(3)}（需 ≤0.05）；` +
            `这份设计（${sig.cases} 条 × ${sig.perCase} 次）的可检出下限是 ${pt(sig.mdd)}`;
      const advice = sig === undefined ? '' : `要确认它，约需 ${casesFor(delta, sig)} 条用例；`;
      return withNoise(
        `通过率涨了 ${(delta * 100).toFixed(1)}pt，但没有任何用例由挂变过，` +
          `而且这个涨幅撑不起结论（${detail}）—— ${advice}别把一次抽样波动写进账本`,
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
  // 早停之后「没有任何用例变好」是对的但不完整：真正的原因是**剩下的用例在基线里
  // 本来就全过**，跑完也只能持平。不写出来，读账本的人会以为这条提案「跑了全部、
  // 一条都没变」，于是把「没跑」当成「没坏」的证据 —— 而它连「方向不对」这个结论
  // 都还没有样本支撑
  const early = earlyStopNote(outcome.candidate);
  return withNoise(early ?? '没有任何用例变好（仅"没变差"，不值得改动资产）', note);
}

/**
 * 早停的候选报告 → 一句可复核的话。不是早停就返回 `undefined`（理由保持原样）。
 *
 * 与 `gate` 的 `decidedNoteOf` 同一件事的两种读者：门说「只比了跑过的那几条」，
 * 这里说「缺的那几条本来也不可能变好」。两处都必须说，否则一边看着像精度不足、
 * 另一边看着像白跑。
 */
function earlyStopNote(candidate: EvalReport): string | undefined {
  if (candidate.skipped === undefined || candidate.skipReason !== 'decided') return undefined;
  return (
    `没有任何用例变好，而且**提前收工**（少跑 ${candidate.skipped} 条：` +
    '剩下的用例在基线里本来就全过，跑完也只能持平）—— 这条提案没有被证明「方向不对」，' +
    '只是没有被证明有用'
  );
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

/**
 * 采纳理由的后缀：**只有当这条改动的收益来自「可诊断性」时**才给一句话。
 *
 * 存在的理由与 `shrinkNote` 一模一样：`acceptProposal` 写的理由取自 `gate.reason`，
 * 而这一类采纳的门结论是「无变化」—— 三个月后回看 journal，那一条与「误采纳」长得
 * 完全一样。缺这一句，等于把当时凭什么采纳的那一半审计线索弄丢了。
 *
 * 反过来，收益来自别处时**不**追加：把「可归因率 2/3 → 3/3」挂在一条真修好了用例
 * 的采纳后面，会让读者以为那是它被采纳的原因。
 */
export function attributionNoteOf(outcome: VerifyOutcome): string | undefined {
  const gain = outcome.attribution;
  if (gain === undefined || !gain.ok) return undefined;
  if (outcome.gate.fixedCases.length > 0 || outcome.gate.passRateDelta !== 0) return undefined;
  return gain.reason;
}
