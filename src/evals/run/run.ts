import { type ModelClient, mapWithConcurrency } from '@migor/agentia';
import type { ToolStubAsset } from '../../assets/tool-stub.js';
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
import { type CaseResult, caseSetFingerprint, type EvalCase, type EvalReport } from '../types.js';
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
  // `shouldContinue` 与 `judge` 一样不进逐条执行的选项：它管的是「还派不派新用例」，
  // 逐条执行器看见它只会多一个没人读的字段
  const { judge: _judgeSeed, shouldContinue: _cb, ...caseOpts } = opts;
  const execOpts = {
    ...caseOpts,
    ...(judgeReady === undefined
      ? {}
      : { judge: { client: judgeReady.client, model: opts.judge?.model ?? 'unknown' } }),
  };
  const results = await mapWithConcurrency(cases, limit, async (c) => {
    // 预算的中断点选在**用例边界**，不选在采样中间：一条用例跑一半停下，那半批样本
    // 与另外几十条的口径不再一致，报告反而更不能读。跳过的条数进 `skipped`，
    // gate 见到它就判 `incomplete` —— 宁可这轮没结论，也不给一个分母悄悄变小的通过率
    if (opts.shouldContinue !== undefined && !opts.shouldContinue()) return null;
    return await runSampled(local ? make() : runner, c, execOpts, repeat);
  });
  const done = results.filter((r): r is CaseResult => r !== null);
  const skipped = results.length - done.length;
  return summarize(done, opts.assets.fingerprint, `${runner.agent.name}@${runner.agent.version}`, {
    ...(skipped > 0 ? { skipped } : {}),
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
function assertEffectsVerifiable(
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
