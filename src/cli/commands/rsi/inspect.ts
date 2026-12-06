import type { ModelClient } from '@migor/agentia';
import { describeError } from '../../../errors.js';
import { loadEvalCases } from '../../../evals/case/load.js';
import { revertLast } from '../../../rsi/accept/accept.js';
import { listApprovals } from '../../../rsi/accept/approval.js';
import { readJournal, repairJournal } from '../../../rsi/record/journal.js';
import { readLedger, revertNote } from '../../../rsi/record/ledger.js';
import { withRsiLock } from '../../../rsi/record/lock-guard.js';
import {
  describeProgress,
  type HoldoutProgress,
  holdoutProgress,
  readHoldoutUses,
} from '../../../rsi/verify/holdout-batch.js';
import { checkRegression, revertPlan } from '../../../rsi/verify/regress.js';
import { boolFlag } from '../../args.js';
import { assetsOf, type CliContext } from '../../context.js';
import type { RemoteStage } from '../../remote/remote-stage.js';
import { json, say, warn } from '../../render/output.js';
import { tuningOf } from '../run.js';

/**
 * `rsi` 的**只读**子命令：`status` / `ledger` / `regress`。
 *
 * 与 `rsi.ts`（提案 → 验证 → 采纳/回滚，会动资产）分开放，是一条刻意的边界：
 * 「看历史」和「改资产」混在一个模块里时，读路径迟早会顺手写点什么。唯一的例外是
 * `regress --revert`，但那也是显式开关，且仍然走 `revertLast` 的指纹校验。
 */

/**
 * 留出集消耗的一行摘要。
 *
 * 放在 `status` 里而不是单开命令：它是**采纳历史的一部分**（这一批被谁用掉了），
 * 而 `status` 正是人回看"最近发生了什么"的地方。`--json` 面刻意不变 ——
 * 改它的形状会让既有脚本静默读错，而这条读数不是机器决策的输入。
 */
function holdoutLine(ctx: CliContext): string | undefined {
  const uses = readHoldoutUses(ctx.config);
  const last = uses[uses.length - 1];
  const tail =
    last === undefined
      ? '；还没用过'
      : `；最近一次${last.passed ? '通过' : '未通过'}（${last.proposalId}）`;
  const progress = progressOf(ctx);
  // 没有留出集时不要印「留出集为空」：绝大多数工程根本没配 holdout，那不是异常状态
  if (progress !== undefined && progress.batches.length > 0) {
    return `${describeProgress(progress)}${tail}`;
  }
  // evals 读不出来（没有目录 / 某个用例写坏）时退回只报次数：`status` 是只读命令，
  // 不该因为一条无关的用例文件而整个失效，但也不能装作没有留出集这回事
  if (uses.length === 0) return undefined;
  const phases = [...new Set(uses.map((u) => u.phase))].sort((a, b) => a - b);
  return `留出集消耗 ${uses.length} 次（批 ${phases.join('、')}）${tail}`;
}

/** 磁盘上的留出用例 → 分批进度；读不出来就返回 undefined（由调用方降级） */
function progressOf(ctx: CliContext): HoldoutProgress | undefined {
  try {
    const holdout = loadEvalCases(ctx.config.evalsDir).filter((c) => c.split === 'holdout');
    return holdoutProgress(ctx.config, holdout);
  } catch {
    return undefined;
  }
}

/**
 * `rsi journal [--repair]` —— 看账本，或者修掉「末行半截」。
 *
 * 存在的理由是一次真实故障形态：append-only 文件被杀在写系统调用中间，只会留下
 * 一行不完整的尾部，而这行会让 `accept` / `regress` / `ledger` / `cycle` **全部**
 * 读不出历史。修复必须是显式动作（带备份），不能是「读的时候悄悄跳过」——
 * 那会让回滚基于一份少了一条记录的历史做决定。
 */
export function journal(ctx: CliContext): number {
  const asJson = boolFlag(ctx.flags, 'json');
  if (boolFlag(ctx.flags, 'repair')) {
    // 截断是写历史文件：与正在跑的 worker 并发时，worker 可能刚追加了一条，
    // 而我们基于旧文本算出的「保留到哪」会把它截掉。锁很便宜，别省。
    const r = withRsiLock(ctx.config, 'rsi journal --repair', () => repairJournal(ctx.config));
    if (asJson) {
      json(r);
      return 0;
    }
    say(
      r.truncated
        ? `已截掉半行：${r.linesBefore} → ${r.linesAfter} 条；备份在 ${r.backupPath}`
        : `没有需要修的半行（${r.linesBefore} 条，末行完整）`,
    );
    return 0;
  }
  const entries = readJournal(ctx.config);
  if (asJson) {
    json(entries);
    return 0;
  }
  if (entries.length === 0) {
    say('journal 还是空的 —— 还没采纳过任何改动');
    return 0;
  }
  say(`共 ${entries.length} 条（最近 5 条）：`);
  for (const e of entries.slice(-5)) {
    const kind = e.kind ?? 'asset';
    const mark = e.reverted === true ? 'revert' : e.status;
    say(
      `  ${new Date(e.at).toISOString()}  ${mark.padEnd(8)}  ${kind}:${e.target}  ${e.proposalId}`,
    );
  }
  return 0;
}

/**
 * `rsi regress [--revert]` —— 采纳之后，当初通过的那些用例现在还通过吗。
 *
 * 默认**只报告不动手**：检测到回归返回退出码 1，回滚要显式 `--revert`。
 * 这不是保守 —— 自动回滚会改资产，而「改资产」是这套系统里唯一不可无声发生的事。
 */
export async function regress(
  ctx: CliContext,
  client?: ModelClient,
  remote?: RemoteStage,
): Promise<number> {
  const asJson = boolFlag(ctx.flags, 'json');
  const report = await checkRegression({
    config: ctx.config,
    assets: assetsOf(ctx),
    ...(remote !== undefined ? { runner: remote.runner } : {}),
    ...(client !== undefined ? { client } : {}),
    ...(ctx.agent !== undefined ? { agent: ctx.agent } : {}),
    ...tuningOf(ctx, assetsOf(ctx)),
  });
  const assetsChanged = report.assetsNow !== report.assetsAtAccept;
  // 已知抖动的那些不算失败（与回归门 `case_regression_flaky` 同一口径）：
  // 单次观测挂掉不能证明「采纳让它变差了」，而按它回滚会冤枉一条真修好东西的改动。
  // 抖动过滤与「哪条够得上回滚」现在都在 `revertPlan` 里，一处算完，`bad` 与回滚共用
  const plan = revertPlan(report.regressed, report.flaky);
  const flaky = new Set(report.flaky);
  // 用例被删/改名同样「监测不到」—— 不能因为「找不到失败」就报绿
  const bad = plan.real.length > 0 || report.missingCases.length > 0;

  // 回滚**在输出之后**做（但错误要捕获）：资产被人手改过时 revertLast 会拒绝，
  // 而那正是最需要看回归报告的场景 —— 先回滚再打印会把报告整个吞掉。
  // 只有抖动迹象时不回滚：那是把噪声当判决。推断级的也不回滚（见 `revertPlan`）。
  let reverted: string | undefined;
  let revertError: string | undefined;
  let revertSkipped: string | undefined;
  if (plan.real.length > 0 && boolFlag(ctx.flags, 'revert')) {
    if (!plan.act) {
      revertSkipped = plan.skip;
    } else {
      try {
        reverted = revertLast(ctx.config, report.proposalId).entry.proposalId;
      } catch (e) {
        revertError = describeError(e);
      }
    }
  }

  if (asJson) {
    json({
      proposalId: report.proposalId,
      cycleId: report.cycleId,
      expected: report.expected,
      inherited: report.inherited,
      actual: report.actual,
      regressed: report.regressed,
      flaky: report.flaky,
      missingCases: report.missingCases,
      assetsAtAccept: report.assetsAtAccept,
      assetsNow: report.assetsNow,
      passRate: report.current.passRate,
      ...(reverted === undefined ? {} : { reverted }),
      ...(revertError === undefined ? {} : { revertError }),
      ...(revertSkipped === undefined ? {} : { revertSkipped }),
    });
  } else {
    // 基准混了两种证据强度：候选实测过的，和「候选没跑到、只看改前基线」的。不写出来，
    // 人会以为这十几条都验证过 —— 而留出集一次只用一批，那批之外的多半没跑。
    const scope =
      report.inherited.length === 0
        ? ''
        : `（其中 ${report.inherited.length} 条候选没跑到，基准取改前基线）`;
    say(
      `监测 ${report.proposalId}（轮次 ${report.cycleId}）：` +
        `采纳时通过 ${report.expected.length} 条${scope}，现在通过 ${report.actual.length} 条`,
    );
    // 资产被手改过时，退步未必是这次采纳造成的 —— 报出来，别让人顺着错误的线索查
    if (assetsChanged) {
      warn('采纳之后资产又被改过：这次退步可能来自那次改动，不是这次采纳');
    }
    for (const r of report.regressed) {
      // 抖动与真回归分开说：混在一句里，人会去查一个并不存在的退步
      const tags = [
        ...(flaky.has(r.case) ? ['已知抖动'] : []),
        ...(r.basis === 'baseline' ? ['基准为改前基线'] : []),
      ];
      const tag = tags.length === 0 ? '' : `（${tags.join('，')}）`;
      say(`  回归${tag} ${r.case}：${r.failures.join('；')}`);
    }
    for (const name of report.missingCases) {
      say(`  缺失 ${name}：基准里通过，但现在没有这条用例（被删或改名）`);
    }
    if (!bad) {
      say(
        report.flaky.length === 0
          ? '没有回归'
          : '没有回归（上面挂掉的那几条是已知抖动，先重跑一次再判断）',
      );
    } else if (reverted !== undefined) {
      say(`已回滚 ${reverted} —— 回滚依据是 journal 里的 before`);
    } else if (revertError !== undefined) {
      warn(`回滚失败：${revertError}（回归仍然存在，请手动处理）`);
    } else if (revertSkipped !== undefined) {
      warn(`没有回滚：${revertSkipped}`);
    } else {
      say('加 --revert 才会自动回滚');
    }
  }

  // 回滚失败是「动作没做成」（2）；回归/缺失是「检查没通过」（1）
  return revertError !== undefined ? 2 : bad ? 1 : 0;
}

/**
 * `rsi ledger` —— 预测 vs 门结论。
 *
 * 刻意叫「门结论」而不是「逐条对账」：`prediction` 是一句话（「a 应转为通过」），
 * 验证给出的是一组用例的门结果，两者只能整体对照，没有一条一条的对齐关系。
 * 假装能逐条对账，读的人会以为账本能算出「预测命中率」那种精确数字。
 */
export function ledger(ctx: CliContext): number {
  const entries = readLedger(ctx.config);
  if (boolFlag(ctx.flags, 'json')) {
    json(entries);
    return 0;
  }
  if (entries.length === 0) {
    say('还没有采纳记录');
    return 0;
  }
  for (const e of entries) {
    const when = new Date(e.at).toISOString().replace('T', ' ').slice(0, 19);
    // 回滚在 journal 里也记成 `status: rejected`（复用同一个 proposalId）；dry-run 的
    // 「本会采纳」在 journal 里根本没有记录。两种都得靠 outcome/dryRun 标出来，
    // 否则账本会给出与事实相反的审计结论
    const label = e.outcome === 'reverted' ? 'reverted' : e.dryRun ? 'dry-run' : e.status;
    say(`${when}  ${label.padEnd(8)}  ${e.proposalId} → ${e.target}  [${e.outcome}]`);
    if (e.prediction !== undefined) say(`            预测：${e.prediction}`);
    // 回滚条目的门结论是**采纳当时**写下的，标成「结果」会让人以为验证判定它失败过
    if (e.gateReason !== undefined) {
      say(`            ${e.outcome === 'reverted' ? '采纳时' : '结果'}：${e.gateReason}`);
    }
    if (e.holdoutReason !== undefined) say(`            留出：${e.holdoutReason}`);
    if (e.outcome === 'reverted') {
      say(`            说明：${revertNote(e.journalReason) ?? '无记录'}`);
    } else if (e.dryRun) {
      say(`            说明：${e.journalReason ?? 'dry-run，没有落盘'}`);
    }
    if (e.cycleId !== undefined) say(`            轮次：${e.cycleId}`);
  }
  return 0;
}

/** `rsi status` —— journal 原样（含回滚记录与当初写下的清单） */
export function status(ctx: CliContext): number {
  const entries = readJournal(ctx.config);
  const pendingApprovals = listApprovals(ctx.config).records;
  if (boolFlag(ctx.flags, 'json')) {
    json({ entries, pending: pendingApprovals });
    return 0;
  }
  // 待批排在历史之前：README 里那句「status 告诉你现在该做什么」——
  // 历史是过去，待批是**现在有一件事等人做**
  if (pendingApprovals.length > 0) {
    say(`待批 ${pendingApprovals.length} 条（结构改动等人放行）：`);
    for (const a of pendingApprovals) {
      say(`  ${a.at.slice(0, 19).replace('T', ' ')}  ${a.id}  ${a.target}（L${a.level}）`);
      say(`            放行：rsi accept --pending ${a.id}`);
      if (a.reason !== '') say(`            当初的门结论：${a.reason}`);
    }
    say('');
  }
  // 留出集进度排在 journal **之前**，而且在「没有采纳记录」时也要打 —— 恰恰是
  // 一轮被留出集否掉之后，人最想知道的两件事就是「还剩几批」与「刚才那批给谁用掉了」。
  // 此前这两句挂在 `entries.length === 0` 的早退之后，于是被拒的工程只剩一句
  // 「还没有任何采纳记录」，看起来像什么都没发生（2026-12-03 在 rsi-warehouse 上撞到）。
  const holdout = holdoutLine(ctx);
  if (holdout !== undefined) say(holdout);
  if (entries.length === 0) {
    // 被拒的提案不进 journal（只有落盘的决定才进），它的正文与理由在 cycle 记录里；
    // 不指个方向的话，「没有采纳记录」会被读成「没有试过」
    say('还没有任何采纳记录（被拒的提案在 rsi ledger 里）');
    return 0;
  }
  for (const e of entries) {
    const when = new Date(e.at).toISOString().replace('T', ' ').slice(0, 19);
    say(`${when}  ${e.status.padEnd(8)}  ${e.proposalId}  ${e.target}`);
    say(`            ${e.reason}`);
    if (e.manifest !== undefined) {
      // `ChangeManifest` 的四个字段在类型上都是必填，但**盘上不保证**：手写的账本行、
      // 早期写侧只记了 prediction 的记录都会进来。一行缺字段不该让整条命令崩掉——
      // status 的价值是"把 20 条记录一次摆出来"，为第 3 条抛异常等于什么都不告诉你。
      const m = e.manifest;
      say(`            假设：${m.hypothesis ?? '（未记）'}`);
      say(`            预测：${m.prediction ?? '（未记）'}`);
      say(`            风险：${m.risk ?? '（未记）'}`);
      say(`            证据：${(m.evidence ?? []).join(', ') || '无'}`);
    }
  }
  return 0;
}
