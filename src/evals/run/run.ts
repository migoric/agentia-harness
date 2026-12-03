import { type ModelClient, mapWithConcurrency } from '@migor/agentia';
import type { AssetSet } from '../../assets/types.js';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { effectiveModel } from '../../run/assembly/app.js';
import type { CaseRunner } from '../../run/case-runner.js';
import { createRunner } from '../../run/runner.js';
import { harnessVersion } from '../../version.js';
import { loadEvalCases } from '../case/load.js';
import { ensureJudgeReady, type JudgeSettings } from '../judge/judge-gate.js';
import { summarize } from '../report/report.js';
import type { SkipReason } from '../report/report-types.js';
import { type CaseResult, caseSetFingerprint, type EvalCase, type EvalReport } from '../types.js';
import { assertEffectsVerifiable } from './assert-effects.js';
import { runSampled } from './sample.js';

// 工具事件提取的唯一实现搬到了 tool-events.ts（序列 / 次数 / 参数共用一份扫描）。
// 保留从本模块再导出：index.ts 与既有测试一直从这里取 toolSequence。
export { toolInvocations, toolSequence } from '../../run/trace/tool-events.js';

/**
 * 跑评测集。
 *
 * 三个刻意的纪律：
 *
 * 1. **不落 trace**（`persistTraces: false`）。评测会跑几十上百次，落盘会把
 *    `traces.jsonl` 变成垃圾场；要留证据就跑 `--keep-traces`，由调用方显式要。
 * 2. **失败即记，不中断**。一条用例挂了不代表后面的没意义 —— RSI 要的是完整的
 *    失败分布，而不是「第一条就停」。
 * 3. **只有「跑崩了」才重试**。断言不通过是**结果**，重试它就等于用采样次数掩盖
 *    问题 —— 那样 RSI 会学到「多试几次就过了」，而不是「这条提示词要改」。
 */
/**
 * 评测的调优与判定口径 —— `runSuite` 与 `verifyProposal`、以及 RSI 的各条路径共用同一份形状。
 *
 * 抽出来是为了**不要两条口径**：RSI 的验证若比基线跑得更宽松（比如超时更长、
 * 重试更多，或者换了一个判官模型），门比较的就不是同一个东西，采纳记录会变成噪声。
 */
export interface SuiteTuning {
  /** 单条用例超时（毫秒）。超时按失败记，不中断整轮 */
  readonly timeoutMs?: number | undefined;
  /**
   * 同时在飞的用例数（缺省 1）。
   *
   * 缺省串行的理由不是保守：并发会让「一轮花了多少钱」与「哪个用例贵」这两件事
   * 互相污染 —— 而 RSI 的成本归因全靠这个。要快就显式开，并接受归因变粗。
   */
  readonly concurrency?: number | undefined;
  /** 只对「run 抛出」重试的次数（缺省 0） */
  readonly retries?: number | undefined;
  /**
   * 每条用例重复采样几次（缺省 1，即不重复）。
   *
   * 与 `retries` 正交，两者不能互相替代：`retries` 是「跑崩了再来一次」
   * （只对崩溃生效，断言失败不重试），`repeat` 是「同样条件多采几次」
   * （对断言结果采样，用来把噪声和真实变化分开）。
   */
  readonly repeat?: number | undefined;
  /**
   * 判官（`--judge`）。给了才会真的去打分；缺席时带 `judge` 的用例只留规则式判定，
   * 而写了 `judge_gate: true` 的用例会**在开跑前**被拒绝（见 `ensureJudgeReady`）。
   *
   * 它放在这份形状里而不是只在 `RunSuiteOptions` 上：基线用判官、候选不用（或者反过来），
   * 通过率的差里就混了一半是判官的口味，而报告上看起来完全正常。同一份调优被
   * `pickTuning` 往下传，是让这件事**没有机会**发生的唯一做法。
   */
  readonly judge?: JudgeSettings | undefined;
}

/**
 * 只把**给了值**的调优键往下传（显式 `undefined` 与「不传」不同，这里保持同一口径）。
 *
 * 放在这里而不是各调用点各写一份：调优键一旦增加（比如将来的 thinking 预算），
 * 漏传一处就会让「基线与候选用了不同的调优」—— 那正是回归门最怕的不可比，
 * 而它不会报错，只会让结论偏向"变好"。
 */
export function pickTuning(o: SuiteTuning): SuiteTuning {
  return {
    ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
    ...(o.concurrency !== undefined ? { concurrency: o.concurrency } : {}),
    ...(o.retries !== undefined ? { retries: o.retries } : {}),
    ...(o.repeat !== undefined ? { repeat: o.repeat } : {}),
    ...(o.judge !== undefined ? { judge: o.judge } : {}),
  };
}

export interface RunSuiteOptions extends SuiteTuning {
  readonly config: HarnessConfig;
  readonly assets: AssetSet;
  readonly agent?: string | undefined;
  /**
   * 换一个「跑用例」的实现（远程服务）。
   *
   * 给了它就跳过本地装配 —— 断言、报告、回归门全部复用，只有「谁来跑」变了。
   * 这是跨服务评测**不长出第二套判据**的唯一做法。
   */
  readonly runner?: CaseRunner | undefined;
  /** 注入模型客户端（测试与重放用）；不传走真实模型 */
  readonly client?: ModelClient | undefined;
  /**
   * 是否把每次评测运行的 trace 落盘（缺省不落）。
   *
   * 缺省不落是纪律：评测会跑几十上百次，落盘会把 `traces.jsonl` 变成垃圾场。
   * 需要回查某条失败用例的链路时显式开，报告里的 `traceId` 才有用。
   */
  readonly keepTraces?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  /** 只跑这些用例（按名） */
  readonly only?: readonly string[] | undefined;
  /**
   * 额外要跑的用例（**不在** `evals/` 下的文件）。
   *
   * 目前唯一的使用者是 `rsi case draft`：草稿在 `evals/_drafts/`，它必须先被跑过
   * 「修复前必红、修复后必绿」才准 promote。走同一条 `runSuite` 而不是另起一套
   * 单例执行器，是为了让「判定一条草稿」与「判定一条正式用例」用的是同一份断言
   * 实现、同一份报告汇总 —— 两套实现迟早在某个边上分叉（多轮、副作用、超时）。
   */
  readonly extraCases?: readonly EvalCase[] | undefined;
  /**
   * 「还要不要接着跑下一条用例」。返回 `false` 时**不再启动新用例**，已跑的表留，
   * 跳过的条数写进报告的 `skipped`（`rsi --max-cost` 用它当中断点）。
   *
   * 为什么是「用例级」而不是「采样级」：`--repeat 3` 的一条用例跑到第 2 次停下，
   * 那半批样本与其它用例的样本数不再一致，而报告的可比性全靠这个一致性。用例级
   * 的代价是「最多多跑一条用例的钱」，换来的是「每一份跑完的报告都是完整的」。
   */
  readonly shouldContinue?: (() => boolean) | undefined;
  /**
   * 每跑完一条用例就回调一次 —— **提前收工的判据**。
   *
   * `shouldContinue` 回答「还该不该派新用例」，但它自己不知道结论，得有人告诉它。
   * 这个回调就是那条线：留出集用它检查「有没有用例已经塌到 0/N」，一旦有，
   * 剩下的用例不可能改变结论（留出集只能否决），继续跑只是花钱确认。
   *
   * 只传**跑完的**结果，不传被跳过的（`null` 不进这里）：接收方要判断的是「看到了
   * 什么」，而「没跑」不是一次观测。并发 > 1 时回调会乱序发生，所以判据必须是
   * 「任意一条满足」这种与顺序无关的形状。
   */
  readonly onCase?: ((r: CaseResult) => void) | undefined;
  /**
   * 提前收工的原因，写进报告的 `skipReason`（缺省 `budget` = 老行为）。
   *
   * 只有真的跳过了才落盘，所以调用方可以无条件传 —— 没早停时它不会出现在报告里。
   *
   * 允许给函数是因为**同一个 `runSuite` 里可能先后有两种早停**：预算在跑到第 3 条时
   * 用完，而判定可能在第 2 条就定下了。调用方在**发起时**还不知道是哪种，只能给一个
   * 「到时候再看」的读法 —— 传一个固定值，报告里就会把「判定已定」写成「预算耗尽」，
   * 而这两种的下一步正相反（一个要加预算，一个补跑也没用）。
   */
  readonly skipReason?: SkipReason | (() => SkipReason) | undefined;
  /**
   * 这些用例**先跑**（按数组顺序），其余保持原有顺序。
   *
   * 理由只有一个：**尽早拿到能定结论的那一条**。验候选时最想知道的是「修好了没有」，
   * 答案藏在基线里失败的那些用例上；把它们排在后面，等于先花钱跑完一堆本来就通过的
   * 用例才知道提案没用（RSI 的 train 集里全绿用例占多数时，这一项就是整轮的一半）。
   *
   * 只改**执行顺序**，不改用例集合：`caseFingerprint` 仍按原序算，所以两份报告
   * 不会因为「这次先跑了哪条」被判成不同的用例集。
   */
  readonly order?: readonly string[] | undefined;
}

/**
 * 「有没有可跑的用例」—— 抽出来是因为它要**在凭据检查之前**回答。
 *
 * 一个工程里没用例、也没配 key，先报哪个决定了人接下来干什么：报「没有评测集」，
 * 他去建用例；报「缺少模型凭据」，他去配一个永远用不上的 key。
 */
export function assertCasesExist(config: HarnessConfig, only?: readonly string[]): void {
  const all = loadEvalCases(config.evalsDir);
  if (all.length === 0) {
    throw new HarnessError(
      'eval.invalid',
      `${config.evalsDir} 下没有用例 —— 没有评测集，RSI 的任何改动都无法被验证`,
    );
  }
  if (only !== undefined && !all.some((c) => only.includes(c.name))) {
    throw new HarnessError('eval.invalid', `--only 没有匹配到任何用例: ${only.join(', ')}`);
  }
}

export async function runSuite(opts: RunSuiteOptions): Promise<EvalReport> {
  const loaded = loadEvalCases(opts.config.evalsDir);
  const extra = opts.extraCases ?? [];
  // 重名立刻炸，不合并：同名两条会让 `--only` 一次跑两遍、报告里同名的两条互相覆盖，
  // 而症状是「这条用例的读数在两次运行之间跳变」—— 一种查不出原因的不稳定
  const clash = extra.find((e) => loaded.some((c) => c.name === e.name));
  if (clash !== undefined) {
    throw new HarnessError(
      'eval.invalid',
      `extraCases 里的 "${clash.name}" 与 evals/ 下的用例重名 —— 草稿必须换一个名字`,
    );
  }
  const all = [...loaded, ...extra];
  if (all.length === 0) {
    throw new HarnessError(
      'eval.invalid',
      `${opts.config.evalsDir} 下没有用例 —— 没有评测集，RSI 的任何改动都无法被验证`,
    );
  }
  const cases =
    opts.only === undefined ? all : all.filter((c) => opts.only?.includes(c.name) ?? false);
  if (cases.length === 0) {
    throw new HarnessError('eval.invalid', `--only 没有匹配到任何用例: ${opts.only?.join(', ')}`);
  }

  // `as CaseRunner` 不是偷懒：本地 `Runner` 的 `model` 是非可选 `string`，而接口里
  // 是可选的（远程可能报不出来）。exactOptionalPropertyTypes 下这个方向需要显式窄化，
  // 反方向才是危险的那个（可选 → 必填），而这里恰好是安全方向。
  const local = opts.runner === undefined;
  const make = (): CaseRunner =>
    opts.runner ??
    (createRunner(
      opts.config,
      opts.assets,
      opts.agent,
      opts.keepTraces === true,
    ) as unknown as CaseRunner);
  const runner = make();
  // 副作用能不能验：本地看有没有桩，远程看对方有没有声明会报世界。两者都不是
  // 「跑了才知道」的事，所以判断放在拿第一个结果之前
  assertEffectsVerifiable(cases, opts.assets.stubs ?? [], {
    local,
    remoteReportsWorld: opts.runner?.worldCapability === 'reported',
  });
  // 判官同理：要它参与判定，校准必须在**跑之前**过 —— 跑完才说「它可能不准」没用，
  // 那份报告已经被人当成证据读过了
  const judgeReady = await ensureJudgeReady(cases, opts.config, opts.judge, opts.signal);
  const limit = Math.max(1, opts.concurrency ?? 1);
  const repeat = Math.max(1, opts.repeat ?? 1);
  // 并发粒度是**用例**，不是单次采样：`--concurrency 4 --repeat 3` 同时飞 4 条用例、
  // 每条内部串行跑 3 次，而不是同时飞 12 个请求。后者会让「一轮花了多少钱」
  // 与「哪条用例贵」互相污染，而 RSI 的成本归因全靠这个
  //
  // 本地 runner 每条用例各建一个：工具桩的世界状态挂在 Runner 上（桩工具的闭包在
  // 装配期就绑定了它），共享一个实例时两条并发的用例会互相 reset 对方的世界 ——
  // 症状是「加 --concurrency 之后通过率莫名其妙掉了一截」，而 trace 里看不出任何异常。
  // 装配是纯内存操作（资产已加载），这个代价可以忽略
  // 逐条执行的上下文：判官在这里被换成「已备好客户端与校准」的那一份。
  // `judge` 先从 `opts` 里摘掉再按需放回 —— `RunSuiteOptions.judge` 允许不给 client
  // （由预检现造），而 `OneShotOptions.judge` 要求一定有；把两个形状混着传，
  // 类型检查会在别处报一个看不出病因的错
  // `shouldContinue` / `onCase` 与 `judge` 一样不进逐条执行的选项：它们管的是
  // 「还派不派新用例」与「跑完之后谁来判」，逐条执行器看见它们只会多两个没人读的字段。
  // `skipReason` 同理 —— 它是**整份报告**的事实，不是某一条用例的
  const {
    judge: _judgeSeed,
    shouldContinue: _cb,
    onCase: _onCase,
    skipReason: _sr,
    ...caseOpts
  } = opts;
  const execOpts = {
    ...caseOpts,
    ...(judgeReady === undefined
      ? {}
      : { judge: { client: judgeReady.client, model: opts.judge?.model ?? 'unknown' } }),
  };
  // 执行顺序与用例集合是两件事：`plan` 只决定谁先跑，指纹 / 判官预检 / 副作用可达性
  // 全部仍按 `cases` 判 —— 换一个顺序不该让用例集指纹跟着变（那是两轮报告可比性的
  // 一半），也不该让预检换个结论
  const plan = opts.order === undefined ? cases : prioritize(cases, opts.order);
  const results = await mapWithConcurrency(plan, limit, async (c) => {
    // 预算的中断点选在**用例边界**，不选在采样中间：一条用例跑一半停下，那半批样本
    // 与另外几十条的口径不再一致，报告反而更不能读。跳过的条数进 `skipped`，
    // gate 见到它就判 `incomplete` —— 宁可这轮没结论，也不给一个分母悄悄变小的通过率
    if (opts.shouldContinue !== undefined && !opts.shouldContinue()) return null;
    const r = await runSampled(local ? make() : runner, c, execOpts, repeat);
    // 回调在**返回结果之前**：早停的判据要能影响下一条用例派不派，
    // 放到 `Promise.all` 之后再调等于等全部跑完才问「要不要继续」
    opts.onCase?.(r);
    return r;
  });
  const done = results.filter((r): r is CaseResult => r !== null);
  const skipped = results.length - done.length;
  return summarize(done, opts.assets.fingerprint, `${runner.agent.name}@${runner.agent.version}`, {
    ...(skipped > 0 ? { skipped } : {}),
    ...(skipped > 0 ? { skipReason: skipReasonOf(opts.skipReason) } : {}),
    // 可比性靠这几个事实判断，缺一条就会把「换了模型 / 改了断言 / 升级了 harness」
    // 读成 agent 的进退步（见 gate.ts 的 case_set_changed 与 model 提示）
    // 远程 runner 报什么模型就写什么；它没报就是 unknown ——
    // 绝不能填本地配置里的模型名（那会让「远程换了模型」在报告里看不出来）
    model:
      opts.runner !== undefined
        ? (opts.runner.model ?? 'unknown')
        : effectiveModel(opts.config, runner.agent as never),
    harnessVersion: harnessVersion(),
    finishedAt: new Date().toISOString(),
    caseFingerprint: caseSetFingerprint(cases),
    // 路由读数可不可观测由 runner 自己说（本地恒等 ⇒ false）。RSI 的 L1 门槛
    // 读它来拒绝「本地改 description」—— 那种报告里的 routeAccuracy 是个常数
    ...(runner.routeObservable === undefined ? {} : { routeObservable: runner.routeObservable }),
    // 判官的校准事实随报告落盘：没有它，读报告的人无法判断「那条 judge 失败」
    // 是不是一个可信的结论 —— 而这正是判官这个特性最容易被误读的地方
    ...(judgeReady?.calibration === undefined
      ? {}
      : {
          judgeCalibration: {
            model: opts.judge?.model ?? 'unknown',
            entries: judgeReady.calibration.entries,
            agreement: judgeReady.calibration.agreement,
            rubrics: judgeReady.calibration.rubrics,
          },
        }),
  });
}

/**
 * 把 `order` 里点名的用例排到前面（按 `order` 的顺序），其余保持原序。
 *
 * 用稳定排序而不是「先跑一批、再跑另一批」：后者要么丢掉剩余用例的相对顺序，
 * 要么得在两批里各判一次判官/桩的可达性。稳定排序让「没被点名的用例」的先后
 * 一字不变 —— 报告的顺序因此只被 `order` 影响，不会被实现细节影响。
 *
 * `order` 里不存在于本次运行的用例名被忽略（不报错）：`--only` 收窄、夹具改名
 * 都会让「目标用例」暂时不在集合里，而那不该让一次验证崩掉。
 */
function prioritize(cases: readonly EvalCase[], order: readonly string[]): readonly EvalCase[] {
  const rank = new Map(order.map((name, i) => [name, i]));
  const at = (name: string): number => rank.get(name) ?? Number.MAX_SAFE_INTEGER;
  return [...cases].sort((a, b) => at(a.name) - at(b.name));
}

/** 惰性 `skipReason` 的求值口 —— 只有真的跳过了才会被调用 */
function skipReasonOf(v: SkipReason | (() => SkipReason) | undefined): SkipReason {
  if (typeof v === 'function') return v();
  return v ?? 'budget';
}

export { assertEffectsReachable, assertEffectsVerifiable } from './assert-effects.js';

/**
 * 断言引擎在 `evals/check.ts`、单用例执行在 `evals/run-one.ts`
 * （判定标准 / 执行语义 / 整轮编排是三种变化原因，此前挤在一个文件里）。
 *
 * `check` 从这里继续导出：`index.ts` 与既有测试一直从 `run.js` 取它，
 * 为一次内部拆分制造 breaking change 不值当。
 */
export { check } from './check.js';
export { type OneShotOptions, runOne } from './run-one.js';
export { aggregateSamples, runSampled } from './sample.js';
