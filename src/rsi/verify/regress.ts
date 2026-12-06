import { existsSync } from 'node:fs';
import type { ModelClient } from '@migor/agentia';
import type { AssetSet } from '../../assets/types.js';
import type { HarnessConfig } from '../../config/index.js';
import { HarnessError } from '../../errors.js';
import { flakyCases } from '../../evals/report/history.js';
import { passedValid, unmeasuredOf, validSamplesOf } from '../../evals/run/broken.js';
import { pickTuning, runSuite, type SuiteTuning } from '../../evals/run/run.js';
import type { CaseResult, EvalReport } from '../../evals/types.js';
import type { CaseRunner } from '../../run/case-runner.js';
import { cyclesDir } from '../paths.js';
import { type CycleRecord, readCycles } from '../record/cycles.js';
import { liveAccepted, readJournal } from '../record/journal.js';
import type { JournalEntry } from '../types.js';

/**
 * 采纳之后的回归监测。
 *
 * RSI 的采纳是一次「用一批用例换来的改动」。但资产会继续演化（后续采纳、人手改），
 * 一条曾经兑现的改动完全可能被后来的改动抵掉 —— 而 journal 里那条记录仍然是
 * `accepted`，看起来一切正常。这个模块专门回答一句话：
 *
 * **当初采纳时通过的那些用例，现在还通过吗？**
 *
 * 三条刻意的边界：
 * 1. **只监测最近一条采纳**。更早的采纳早已被后续改动覆盖，拿它当基准会把
 *    「正常演进」误报成回归。
 * 2. **找不到当时的验证记录就报错**，不猜。没有 `candidate` 报告时无法区分
 *    「用例本来就没过」与「它退步了」，猜出来的回归比不报更坏。
 * 3. **只读**。回滚是调用方（CLI 的 `--revert`）显式决定的事，且仍走
 *    `revertLast` 的指纹校验 —— 监测自己不许动资产。
 */
export interface Regression {
  readonly case: string;
  /** 现在的失败原因（采纳时它是通过的，所以这里一定有内容） */
  readonly failures: readonly string[];
  /**
   * 基准是哪来的，决定这条告警有多硬。
   *
   * - `candidate`：候选在那轮验证里**真的跑过**它，且跑过了。这是观测。
   * - `baseline`：候选没跑到它（留出集分批，一次只用一批），基准取的是**改前基线**
   *   上的通过。改动没覆盖它，但它和改动在同一套资产上 —— 这是这套系统里能得到的最
   *   接近的基准，仍值得报，只是「当时通过」是推断而非观测。
   */
  readonly basis: 'candidate' | 'baseline';
}

export interface RegressReport {
  readonly proposalId: string;
  readonly cycleId: string;
  /** 采纳当时通过的用例（train + holdout 合并；含「候选没跑到、取自改前基线」的那些） */
  readonly expected: readonly string[];
  /**
   * `expected` 里**候选没跑到**、基准取自改前基线的那些用例名。
   *
   * 单独交出来是为了让人能区分两种证据强度：这些用例的「当时通过」是推断（改动没
   * 覆盖到它），而不是那轮验证的观测。回归照报，但读者要知道它比实测的那批软一档。
   */
  readonly inherited: readonly string[];
  /** 现在通过的用例 */
  readonly actual: readonly string[];
  /** 采纳时通过、现在挂了的用例 */
  readonly regressed: readonly Regression[];
  /**
   * `regressed` 里**已知抖动**的那些用例名（历史账本判过「同条件时通时挂」）。
   *
   * 存在的理由是 2026-11-28 真机实测：一条采纳刚通过留出集，三分钟后 `rsi regress`
   * 就报 `draft-refund` 回归 —— 而那条用例同一条件下几分钟前刚通过。单次观测的
   * 抖动被读成回归时，`--revert` 会把一条**真的修好了东西**的采纳回滚掉。
   *
   * 只降级、不隐藏：这些名字仍然出现在 `regressed` 里，输出会单独标出「已知抖动」，
   * 退出码不算失败 —— 与回归门 `case_regression_flaky` 同一口径（放过一次真退步
   * 的代价，比每次都冤枉一条好改动小）。
   */
  readonly flaky: readonly string[];
  /** 采纳时通过、但现在连用例都不存在的（被删/改名）—— 监测覆盖不到，不能算绿 */
  readonly missingCases: readonly string[];
  readonly current: EvalReport;
  /** 采纳后的资产指纹（journal 里记的） */
  readonly assetsAtAccept: string;
  /** 当前资产指纹 —— 与上面不同说明期间有人手改过 */
  readonly assetsNow: string;
}

export interface RegressOptions extends SuiteTuning {
  readonly config: HarnessConfig;
  readonly assets: AssetSet;
  readonly agent?: string | undefined;
  readonly client?: ModelClient | undefined;
  readonly signal?: AbortSignal | undefined;
  /**
   * 换一个「谁来跑」的实现（远程服务）。
   *
   * 回归检查的意义是「采纳之后那条用例还过不过」——所以它必须评测**真正在服务的那份**。
   * 不接 runner 的话，远程模式下它会退回本地装配：那样得到的是本地资产的成绩，而线上
   * 到底怎么样没人知道，报告却是一份绿。
   */
  readonly runner?: CaseRunner | undefined;
}

export async function checkRegression(opts: RegressOptions): Promise<RegressReport> {
  const last = lastAccepted(opts.config);
  const { cycle, candidate } = findCandidate(opts.config, last.proposalId);

  const current = await runSuite({
    config: opts.config,
    assets: opts.assets,
    ...(opts.runner !== undefined ? { runner: opts.runner } : {}),
    ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
    ...(opts.client !== undefined ? { client: opts.client } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    ...pickTuning(opts),
  });

  // 全部用例都**没交出结果** ≠ 回归。缺凭据 / 端点挂掉时每条都没有读数，若当成
  // 回归，`--revert` 会把一条本来正常的采纳回滚掉 —— 那是这套系统里最不该发生的误伤。
  //
  // 判据是「有效采样数为 0」，不是「代表样本的 stopReason 属于那三个」：多采样时
  // 用例级的 `stopReason` 只是**代表样本**（失败优先）的收尾原因，一条「2 过 1 超时」
  // 的用例也带着 `timeout`。按它判会把「每条都抖了一下」误报成「全都没跑起来」，
  // 而那批用例其实交出了 2/3 的读数。
  const blind = current.cases.filter((c) => validSamplesOf(c) === 0);
  if (noReadingsOf(current.cases)) {
    throw new HarnessError(
      'rsi.no_baseline',
      `所有用例都没跑起来（${blind[0]?.stopReason ?? 'unknown'}）—— 这不是回归，` +
        '先检查凭据、端点与网络。拒绝在基础设施故障上判回归（会误回滚正常采纳）',
    );
  }

  // 基准 = 候选**实测**通过的 ＋ 改前基线通过、但候选**没跑到**的。
  //
  // 后半句补的是一个真洞：候选只跑 train ＋ 一批留出集（`holdout-batch.ts` 分批），
  // 留出集的其余批次既不在候选报告里、也不会被复用 —— 采纳一落地，它们就永久退出
  // 监测，而它们是当初花了钱验过的。`rsi-warehouse` 实测形状：18 条用例里一次采纳
  // 只看得到 5 条 train ＋ 2~4 条留出，剩下 9~11 条既往不咎。
  //
  // 口径是**候选优先**：候选跑过的用例一律以候选为准（跑了没过就是没过，不能借基线
  // 翻案）；只有候选没跑过的才回退到「改前通过」。
  const measuredAll = new Set(candidate.cases.map((c) => c.name));
  const measured = candidate.cases.filter((c) => passedValid(c)).map((c) => c.name);
  const inherited = (cycle.baseline?.cases ?? [])
    .filter((c) => passedValid(c) && !measuredAll.has(c.name))
    .map((c) => c.name);
  const expected = [...measured, ...inherited];
  const { actual, regressed } = verdictsOf(expected, current.cases, inherited);
  // 采纳时通过、现在**连用例都不在了**（被删/改名）：监测覆盖不到，不能算绿
  const present = new Set(current.cases.map((c) => c.name));
  const missingCases = expected.filter((n) => !present.has(n));

  // 抖动降级：账本判过「同条件时通时挂」的用例，单独一次失败不足以判回归。
  // 读不到账本就当没有抖动记录（宁可多报一次，也不要静默放过真退步）
  const flakySet = flakyCases(opts.config);
  const flaky = regressed.map((r) => r.case).filter((n) => flakySet.has(n));

  return {
    proposalId: last.proposalId,
    cycleId: cycle.cycleId,
    expected,
    inherited,
    actual,
    regressed,
    flaky,
    missingCases,
    current,
    assetsAtAccept: last.assetsAfter,
    assetsNow: opts.assets.fingerprint,
  };
}

/**
 * 这批用例是不是**一条读数都没交出来** —— 端点挂了、凭据过期、全线超时。
 *
 * 用「有效采样数为 0」而不是「代表样本的 stopReason 属于那三个」：后者在
 * `--repeat > 1` 时会误报。用例级 `stopReason` 记的是**代表样本**（失败优先）的
 * 收尾原因，于是「2 过 1 超时」的用例也带着 `timeout`；五条这样的用例会让旧判据
 * 得出「所有用例都没跑起来」，而那批跑分其实交出了 2/3 的读数。
 *
 * 单次采样的 `error` 仍然算没跑起来（`validSamplesOf` 对它给 0）——「一条用例全崩」
 * 与「每一条都崩」在单次采样下没有区别，那正是这个守卫原本要挡的端点故障。
 *
 * 导出是为了单测能直接造形状；`checkRegression` 是它唯一的调用方。
 */
export function noReadingsOf(cases: readonly CaseResult[]): boolean {
  return cases.length > 0 && cases.every((c) => validSamplesOf(c) === 0);
}

/**
 * 监测口径的判定：哪些用例「现在还过」、哪些算退步。
 *
 * 两个口径都走 `evals/run/broken.ts` 那把尺子 —— 与回归门、Fisher 分母、归因共用：
 *
 * - **「过了」用 `passedValid`**，不是报告里的 `passed`。后者按发起过的采样算（崩掉
 *   的那次也算「没通过」），于是「3 次采样 1 过 2 崩」读起来和「真的挂了」一样。
 *   监测若照抄它，一次端点抖动就能让 `--revert` 回滚一条真修好了东西的采纳。
 * - **「没有读数」用 `unmeasuredOf`，不判退步**。所有采样都没跑成是基础设施故障，
 *   不是资产变差；把它记成回归同样会引来一次错误回滚。
 *
 * 导出是为了单测能直接造报告：这两个口径只在 `--repeat > 1` 时才分叉，而走完整
 * 链路造一次多采样跑分要起模型。
 *
 * `inherited` 是基准里「候选没跑到、取自改前基线」的那些用例名。它们的回归同样成立
 * —— 改动没覆盖它们，但也不该把它们从通过弄成失败 —— 只是 `basis` 会标出来，让
 * 读者知道这条告警的证据比候选实测的那批软一档。
 */
export function verdictsOf(
  expected: readonly string[],
  current: readonly CaseResult[],
  inherited: readonly string[] = [],
): { readonly actual: readonly string[]; readonly regressed: readonly Regression[] } {
  const actual = current.filter((c) => passedValid(c)).map((c) => c.name);
  const passing = new Set(actual);
  const wanted = new Set(expected);
  const prior = new Set(inherited);
  return {
    actual,
    regressed: current
      .filter((c) => wanted.has(c.name) && !passing.has(c.name) && !unmeasuredOf(c))
      .map((c) => ({
        case: c.name,
        failures: c.failures.length === 0 ? [`stopReason=${c.stopReason}`] : c.failures,
        basis: prior.has(c.name) ? ('baseline' as const) : ('candidate' as const),
      })),
  };
}

export interface RevertPlan {
  /** 真回归（已排除已知抖动）—— `bad` 与回滚共用这一份，不再各过滤一次 */
  readonly real: readonly Regression[];
  /** 该不该真动手 */
  readonly act: boolean;
  /** 不动手时的一句话理由（只有存在真回归、却够不上动手时才给） */
  readonly skip?: string | undefined;
}

/**
 * `--revert` 该不该真回滚。
 *
 * 判据只有一条：**有没有一条「候选实测过又变红」的回归**。
 *
 * `basis === 'baseline'` 的那些是推断：采纳那轮候选根本没跑过它们（留出集一次只用
 * 一批），基准取自改前基线。它们值得报 —— 说明改动的影响溢出了测量范围 —— 但不值得
 * 让机器去改资产：证据是推断，动作却不可逆。
 *
 * 也不让它静默：`skip` 带一句人话，CLI 打出来、退出码仍是 1。**看见了，但不替人下判决。**
 */
export function revertPlan(regressed: readonly Regression[], flaky: readonly string[]): RevertPlan {
  const known = new Set(flaky);
  const real = regressed.filter((r) => !known.has(r.case));
  if (real.some((r) => r.basis === 'candidate')) return { real, act: true };
  if (real.length === 0) return { real, act: false };
  return {
    real,
    act: false,
    skip:
      `只有「基准为改前基线」的回归（${real.map((r) => r.case).join('、')}）：` +
      '采纳那轮没跑过它们，回滚与否得人看',
  };
}

/** journal 里最近一条**仍生效**的文本采纳（代码补丁有自己的回滚入口，不混） */
export function lastAccepted(config: HarnessConfig): JournalEntry {
  // 必须排除已回滚的采纳：回滚是 append-only，原 accepted 行不动 —— 不排除的话，
  // 回滚之后本函数仍盯着已作废的提案，把「回滚的预期结果」报成回归
  const accepted = liveAccepted(readJournal(config), 'asset');
  const last = accepted[accepted.length - 1];
  if (last === undefined) {
    throw new HarnessError(
      'rsi.no_baseline',
      'journal 里没有任何采纳记录 —— 还没改过东西，没有可监测的回归',
    );
  }
  return last;
}

/**
 * 从轮次记录里找回「那次采纳时的候选结果」。
 *
 * 刻意**不**用 journal 里的 `after` 重跑一遍去重建基准：那是「现在能不能过」，
 * 而监测要的是「当时过没过」—— 两者混用会把回归判成通过。
 */
function findCandidate(
  config: HarnessConfig,
  proposalId: string,
): { cycle: CycleRecord; candidate: EvalReport } {
  const dir = cyclesDir(config);
  if (!existsSync(dir)) {
    throw new HarnessError(
      'rsi.no_baseline',
      `找不到 ${proposalId} 的验证记录（${dir} 不存在）—— 没有基准就无法判断回归`,
    );
  }
  // 解析与形状校验都归 cycles.ts：同一份目录此前有两份读实现，且两份对坏记录的
  // 表现不一样（这里 HarnessError、账本里原生 TypeError）
  const hits: { cycle: CycleRecord; candidate: EvalReport }[] = [];
  for (const cycle of readCycles(config)) {
    const hit = cycle.verified.find((v) => v.proposal.id === proposalId);
    if (hit === undefined) continue;
    // train 与 holdout 的候选结果分开存（验证是两个口径），基准要合起来才是完整集合
    const cases = [...hit.candidate.cases, ...(hit.holdout?.candidate.cases ?? [])];
    hits.push({ cycle, candidate: { ...hit.candidate, cases } });
  }
  if (hits.length === 0) {
    throw new HarnessError(
      'rsi.no_baseline',
      `轮次记录里找不到 ${proposalId} 的验证结果 —— 没有基准就无法判断回归（不猜）`,
    );
  }
  // 优先「这一轮真的采纳了它」的那份记录：手工提案 id 被复用时（先失败、后成功），
  // 取第一个命中会拿到旧的失败验证。同 id 多条采纳记录时取最后一条（最新）。
  const accepted = hits.filter((h) => h.cycle.accepted.some((p) => p.id === proposalId));
  const pool = accepted.length > 0 ? accepted : hits;
  const chosen = pool[pool.length - 1];
  if (chosen === undefined) {
    throw new HarnessError('rsi.no_baseline', `找不到 ${proposalId} 的可用基准`);
  }
  return chosen;
}
