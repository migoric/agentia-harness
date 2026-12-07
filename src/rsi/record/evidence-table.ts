import type { WorkspacePaths } from '../../config/index.js';
import type { VerifyOutcome } from '../types.js';
import { type CycleRecord, readCycles } from './cycles.js';

/**
 * 证据表 —— 把「历次改动」排成同一张表：**这一轮花了多少、换到了几条翻转**。
 *
 * ## 为什么值得单独一个命令
 *
 * 九个陌生工程（`rsi-blank` … `rsi-triage`）跑出来的结论此前只散落在 `docs/rsi.md`
 * 的十来个小节里，每一节的预算、用例数、token 都不一样。把它们横着比是不成立的：
 * 花三倍预算多修一条用例，与花同样预算修同一条，在叙事里长得一模一样。
 *
 * 这张表不做判定，只做**对齐**：同一份用例集、同一套预算口径、同一列读数。
 * 有了它，`docs/rsi.md` 里那些「+66.7pt / token +94.6%」才能被读成「这一轮值不值」，
 * 而不是「这一轮很猛」。
 *
 * ## 三条刻意的口径
 *
 * 1. **「翻转」只认采纳的那一条**（`accepted` 里能对上 `verified` 的那些）。一轮
 *    验三个候选、只有一个落盘时，把三份报告的 `fixedCases` 加在一起会把「试过的
 *    收益」写成「买到的收益」—— 那正是这张表要防的夸大。
 * 2. **分母缺失就不给比值**。`usdPerFixed` 只在「有美元读数」且「有翻转」时给；
 *    缺一个就返回 `undefined`，而不是算一个看起来像结论的数。
 * 3. **成本读不到时明确说「不知道」**。老记录的 `costUsd` 缺席，写 0 会让「没读数」
 *    与「免费」变成同一个数 —— 与报告侧 `costKnown` 同一条纪律。
 *
 * 只读：不写任何文件，也不改历史。坏记录由 `readCycles` 拒绝（那是对的：静默跳过
 * 会让「每美元翻转数」的分母被悄悄改小）。
 */
export interface EvidenceRow {
  readonly cycleId: string;
  /** 改前那批用例里挂了几条；`cycle.baseline` 缺席（老记录）时为 `undefined` */
  readonly failuresBefore: number | undefined;
  /** 这一轮验了几条候选 */
  readonly verified: number;
  /** 落盘了几条（一轮最多一条，但老记录里可能更多） */
  readonly accepted: number;
  /** 采纳的那几条一共让几条用例由挂变过 */
  readonly fixed: number;
  /** 留出集的结论；`none` = 这个工程没配留出集 */
  readonly holdout: 'pass' | 'fail' | 'skipped' | 'none';
  /** 可归因率涨了几条（`attribution.ok` 的那些）；0 = 这一轮没有可诊断性收益 */
  readonly attributionGained: number;
  readonly tokens: number | undefined;
  readonly usd: number | undefined;
  /**
   * `usd` 是不是**完整**读数。`false` = 下界（至少一条用例没定价）。
   *
   * 单独一个字段而不是把下界的值丢掉：丢掉会让「花了 0.007 但有一分没算清」
   * 变成「不知道花了多少」，而前者至少能当上界约束用。
   */
  readonly costKnown: boolean;
  readonly dryRun: boolean;
}

export interface EvidenceTotals {
  readonly cycles: number;
  readonly accepted: number;
  readonly fixed: number;
  readonly attributionGained: number;
  readonly tokens: number;
  readonly usd: number;
  /**
   * 每一条用例翻转花了多少美元 —— **只在两项读数都成立时给**。
   *
   * 缺席的两种情形必须分开想：没有美元读数（老记录 / 未定价模型）与没有翻转
   * （钱花了、用例一条没动）都不是同一个结论，所以这里只给一个 `undefined`，
   * 由调用方读 `usd`/`fixed` 两个原始数自己说清是哪一种。
   */
  readonly usdPerFixed: number | undefined;
  /** 有美元读数的轮次数（`usdPerFixed` 的样本量） */
  readonly usdKnownCycles: number;
}

export interface EvidenceReport {
  readonly rows: readonly EvidenceRow[];
  readonly totals: EvidenceTotals;
  /** 一句话说明这份表现在能回答什么、不能回答什么（挂在末尾，不给默认值的错觉） */
  readonly note: string;
  /** 成本读数是**下界**的轮次数（至少一条用例没定价）—— 比值不用它们 */
  readonly lowerBoundCycles: number;
}

export function evidenceTable(config: WorkspacePaths): EvidenceReport {
  const rows = readCycles(config).map(rowOf);
  return {
    rows,
    totals: totalsOf(rows),
    note: noteOf(rows),
    lowerBoundCycles: rows.filter((r) => r.usd !== undefined && !r.costKnown).length,
  };
}

function rowOf(cycle: CycleRecord): EvidenceRow {
  // 采纳的那一条对应的验证结果 —— 按 **proposal.id** 对，不按位置：一轮里
  // `verified` 的顺序是候选顺序，而 `accepted` 只记落盘的那个
  const winners = cycle.accepted
    .map((p) => cycle.verified.find((v) => v.proposal.id === p.id))
    .filter((v): v is VerifyOutcome => v !== undefined);
  return {
    cycleId: cycle.cycleId,
    failuresBefore:
      cycle.baseline === undefined
        ? undefined
        : cycle.baseline.cases.filter((c) => !c.passed).length,
    verified: cycle.verified.length,
    accepted: cycle.accepted.length,
    fixed: winners.reduce((n, v) => n + v.gate.fixedCases.length, 0),
    holdout: holdoutOf(winners[0]),
    attributionGained: cycle.verified.reduce(
      (n, v) => n + (v.attribution?.ok === true ? v.attribution.gained.length : 0),
      0,
    ),
    tokens: cycle.tokens,
    usd: cycle.costUsd,
    costKnown: cycle.costKnown === true,
    dryRun: cycle.dryRun,
  };
}

/**
 * 留出集结论 —— **只看采纳的那一条**。
 *
 * 被否掉的那条也验过留出集（所以它有 `holdout.gate.ok === false`），把它的失败
 * 记成「这一轮的留出集没过」会把一次正确的否决读成一次事故。
 */
function holdoutOf(winner: VerifyOutcome | undefined): EvidenceRow['holdout'] {
  if (winner === undefined) return 'none';
  if (winner.holdout !== undefined) return winner.holdout.gate.ok ? 'pass' : 'fail';
  // 没验成（批次用完 / 预算不够）：与「没配」是两件事，混一起会让「留出集覆盖了
  // 多少轮」这个数偏高
  return winner.holdoutSkipped === undefined ? 'none' : 'skipped';
}

function totalsOf(rows: readonly EvidenceRow[]): EvidenceTotals {
  const usdRows = rows.filter((r) => r.usd !== undefined);
  // 比值只取**完整读数**的那些轮次：下界当分母会高估效率，而高估的方向恰好是
  // 「这套系统比实际更划算」—— 一张自我表扬的表比没有表更坏
  const exact = usdRows.filter((r) => r.costKnown);
  const exactFixed = exact.reduce((n, r) => n + r.fixed, 0);
  const exactUsd = exact.reduce((n, r) => n + (r.usd ?? 0), 0);
  const fixed = rows.reduce((n, r) => n + r.fixed, 0);
  const usd = usdRows.reduce((n, r) => n + (r.usd ?? 0), 0);
  return {
    cycles: rows.length,
    accepted: rows.reduce((n, r) => n + r.accepted, 0),
    fixed,
    attributionGained: rows.reduce((n, r) => n + r.attributionGained, 0),
    tokens: rows.reduce((n, r) => n + (r.tokens ?? 0), 0),
    usd,
    usdPerFixed: exactFixed > 0 && exactUsd > 0 ? exactUsd / exactFixed : undefined,
    usdKnownCycles: exact.length,
  };
}

/**
 * 表尾那句「这份表不能回答什么」。
 *
 * 不写会怎样：一张「3 轮、翻转 5 条、每条约 0.09 美元」的表读起来像一条产线读数，
 * 而它其实只覆盖了这个工程到目前为止的十几次尝试，且**用例集一直在变**（`case draft`
 * 会加用例）—— 于是「每美元翻转数」在跨用例集的两轮之间并不是同一个单位。
 */
function noteOf(rows: readonly EvidenceRow[]): string {
  const unknownUsd = rows.filter((r) => r.usd === undefined).length;
  if (rows.length === 0) return '还没有轮次记录 —— 先跑一轮：harness rsi';
  const parts = ['翻转只算**采纳的那一条**（验过没落盘的不算买到），美元只算有读数的轮次'];
  if (unknownUsd > 0) parts.push(`另有 ${unknownUsd} 轮没有美元读数（未定价模型或老记录）`);
  const lower = rows.filter((r) => r.usd !== undefined && !r.costKnown).length;
  if (lower > 0) parts.push(`${lower} 轮只有下界读数（标 ~），比值不用它们`);
  parts.push('跨轮比之前先看用例集是否被 `rsi case draft` 加过 —— 单位不同就不是同一个比值');
  return parts.join('；');
}
