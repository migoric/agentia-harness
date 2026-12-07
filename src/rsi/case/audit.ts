/**
 * 用例判据强度盘点 —— 「这条用例到底靠什么判对错」。
 *
 * ## 为什么值得一条命令
 *
 * 一份用例集看起来有 20 条用例，实际可能只有 4 条能真的抓住错误：
 * 另外 16 条只断言「正文里有『已退款』三个字」—— 模型说「未退款，因为…」时，
 * 子串照样命中，于是判绿。这类**假绿**不会让任何东西变红，只会让通过率缓慢上移，
 * 而 RSI 恰好在每一轮都比上一轮的通过率 —— 它会把假绿当成资本记进账本。
 *
 * 所以这份盘点是**只读**的、零成本的，且不判任何一条用例的对错：它只回答
 * 「这一版的用例集里，有多少条是硬判据」。
 *
 * ## 分级（由强到弱，取用例里**最硬**的那一条断言）
 *
 * - `环境观测`：`expect_effects` —— 世界真的变成了它该有的样子。工具带着正确入参
 *   返回 error、模型什么都没调就回「已处理」，这两种错在文本与调用序列上都是满分。
 * - `可执行观测`：工具名 / 精确次数 / 入参子串 / 命中技能 / `expect_stop` / `route`。
 *   它证明「它做了这件事」，不证明「做完之后世界对了」。
 * - `软判据`：`contains` / `not_contains` / `matches` / `not_matches`，以及只靠
 *   `judge_gate` 的用例（清单本身是断言，但那是模型给模型打分）。
 *   **`not_matches` 比 `contains` 强一档**（它挡的是一整类写法），但仍然只是文本 ——
 *   2026-12-02 真机上同一条金额被写成 `12800` / `12,800` / `12,800.00` 三种，
 *   子串列举漏掉的那一种就是假绿。
 * - `只判没崩`：只剩 `ok` / `max_tokens` / `max_iterations` / `max_duration_ms`。
 *   它唯一能发现的是「跑了没报错」。
 *
 * 判官（`judge`）**不算强级**：它再准也是模型给模型打分，而 `judge_gate` 还要求
 * 先过校准。所以带判官的用例保留它本来的级别，只在附注里点出来 —— 判官是补充，
 * 不是替代「世界变了没有」。
 */

import { loadEvalCases } from '../../evals/case/load.js';
import type { EvalCase } from '../../evals/types.js';

export type JudgeStrength = '环境观测' | '可执行观测' | '软判据' | '只判没崩';

/** 由强到弱 —— 顺序即 `LEVELS.reduce` 的优先级，也是输出排序的依据 */
export const STRENGTHS: readonly JudgeStrength[] = ['环境观测', '可执行观测', '软判据', '只判没崩'];

/** 一条用例的判定：级别 + 支撑它的断言名（`undefined` 级的来源，进附注） */
export interface CaseAudit {
  readonly name: string;
  readonly split: 'train' | 'holdout';
  readonly strength: JudgeStrength;
  /** 这个级别是被哪些断言撑起来的（人要知道「凭什么算硬」） */
  readonly basis: readonly string[];
  /** 只判没崩、却配了不该参与判定的东西（判官 / 软断言）—— 提一句，不判错 */
  readonly note?: string | undefined;
}

export interface AuditReport {
  readonly cases: readonly CaseAudit[];
  /** 每一级各几条（键固定为 `STRENGTHS`，零条也在，便于表格对齐） */
  readonly counts: Readonly<Record<JudgeStrength, number>>;
  readonly total: number;
  /** 硬判据（环境观测 + 可执行观测）的条数与占比 */
  readonly hard: number;
  readonly hardRate: number;
  /** 结论一句话：这份用例集能不能撑起 RSI 的采纳判据 */
  readonly verdict: string;
}

export function auditCases(root: string): AuditReport {
  const cases = loadEvalCases(root).map(auditOf);
  const counts = Object.fromEntries(STRENGTHS.map((s) => [s, 0])) as Record<JudgeStrength, number>;
  for (const c of cases) counts[c.strength] += 1;
  const total = cases.length;
  const hard = counts.环境观测 + counts.可执行观测;
  return {
    cases,
    counts,
    total,
    hard,
    hardRate: total === 0 ? 0 : hard / total,
    verdict: verdictOf(counts, total, hard),
  };
}

function auditOf(c: EvalCase): CaseAudit {
  const e = c.expect;
  const basis: string[] = [];
  if (e.effects !== undefined && e.effects.length > 0) basis.push('expect_effects');
  // 路由是**可执行观测**：它读的是真的派给了谁，不是文本
  if (c.route !== undefined) basis.push('expect_route');
  if (e.tools !== undefined && e.tools.length > 0) basis.push('expect_tools');
  if (e.toolCounts !== undefined && Object.keys(e.toolCounts).length > 0) basis.push('tool_counts');
  if (e.toolArgs !== undefined && e.toolArgs.length > 0) basis.push('tool_args');
  if (e.skills !== undefined && e.skills.length > 0) basis.push('expect_skills');
  if (e.stop !== undefined && e.stop.length > 0) basis.push('expect_stop');
  if (e.matches !== undefined) basis.push('expect_matches');
  if (e.notMatches !== undefined && e.notMatches.length > 0) basis.push('expect_not_matches');
  if (e.contains !== undefined && e.contains.length > 0) basis.push('expect_contains');
  if (e.notContains !== undefined && e.notContains.length > 0) basis.push('expect_not_contains');
  // 只靠判官的用例：`expect` 可以是空的，此时唯一的判据就是评分清单
  if (basis.length === 0 && c.judgeGate === true) basis.push('judge_gate');

  const { strength, levelBasis } = classify(basis);
  const note = noteOf(strength, c);
  return {
    name: c.name,
    split: c.split ?? 'train',
    strength,
    basis: levelBasis,
    ...(note === undefined ? {} : { note }),
  };
}

const HARD_OBSERVATION = new Set([
  'expect_route',
  'expect_tools',
  'tool_counts',
  'tool_args',
  'expect_skills',
  'expect_stop',
]);
const TEXT_MATCH = new Set([
  'expect_matches',
  'expect_not_matches',
  'expect_contains',
  'expect_not_contains',
]);

function classify(basis: readonly string[]): {
  strength: JudgeStrength;
  levelBasis: readonly string[];
} {
  // `effects` 是最强的一级，把别的断言全比下去：它证明世界变了，而其余只证明过程
  if (basis.includes('expect_effects')) {
    return { strength: '环境观测', levelBasis: ['expect_effects'] };
  }
  const observed = basis.filter((b) => HARD_OBSERVATION.has(b));
  if (observed.length > 0) return { strength: '可执行观测', levelBasis: observed };
  const text = basis.filter((b) => TEXT_MATCH.has(b));
  if (text.length > 0) return { strength: '软判据', levelBasis: text };
  // 什么都不写 = 只判 `ok`（缺省 true）。这不是「没有断言」，是「只断言没崩」
  return { strength: '只判没崩', levelBasis: ['ok'] };
}

/**
 * 附注：只在会**误导**的地方给一句。
 *
 * 三处值得说：
 * - 只判没崩却配了判官 —— 判官默认不进 `passed`，所以这条用例实际什么都没验；
 * - 只判没崩却给了 `max_tokens` / `max_iterations` —— 那两道闸是「别太贵」，不是对错；
 * - 只判没崩却配了 `expect_contains` 之外的东西…（不会发生，`classify` 已分档）。
 */
function noteOf(strength: JudgeStrength, c: EvalCase): string | undefined {
  const judge =
    c.judgeRubric === undefined
      ? undefined
      : c.judgeGate === true
        ? '判官参与判定（已过校准），但它仍不是「世界对了没有」的证据'
        : '配了判官但没开 `judge_gate`：判官读数不进 passed';
  if (strength !== '只判没崩') return judge;
  // 走到这里说明这条用例除了「没崩」什么都没断言。判官在场要说两句：
  // 它不进 passed（所以什么都没验），而这段附注是读者唯一会看到的那句
  if (judge !== undefined) return `${judge} —— 这条实际只判了没崩`;
  const caps = [
    ...(c.expect.maxTokens === undefined ? [] : ['max_tokens']),
    ...(c.expect.maxIterations === undefined ? [] : ['max_iterations']),
    ...(c.expect.maxDurationMs === undefined ? [] : ['max_duration_ms']),
  ];
  return caps.length === 0
    ? '只有 `ok`（不写就是 true）—— 模型答什么都算过'
    : `只有 ${caps.join(' / ')}：那是「别太贵 / 别太慢」，不是对错`;
}

/**
 * 结论一句话 —— 门槛是**人定的**，所以写在代码里而不是文档里，改它要改这段。
 *
 * 60% 不是统计推导出来的：它对应「主 agent + 两三条关键技能各自有可执行断言」这个
 * 最低可用形状。低到 1/3 时，门的通过率读数基本由软断言决定，而 RSI 会在假绿上
 * 连续采纳 —— 那是 2026-12-02 `rsi-ledger` 连采纳两条噪声提案的同一个病根。
 */
function verdictOf(
  counts: Readonly<Record<JudgeStrength, number>>,
  total: number,
  hard: number,
): string {
  if (total === 0) return '这个工程还没有用例 —— 先写一条能判对错的，再谈 RSI';
  const soft = total - hard;
  const rate = `${((hard / total) * 100).toFixed(0)}%`;
  if (hard === 0) {
    return `硬判据 0/${total}：全部靠软判据或「只判没崩」—— 这时候的通过率不能当判据用`;
  }
  if (hard / total < 0.6) {
    return (
      `硬判据 ${hard}/${total}（${rate}），低于 60% —— ` +
      `剩下 ${soft} 条在改措辞时会假绿，而假绿只会让通过率上移`
    );
  }
  const worst = counts.只判没崩;
  return (
    `硬判据 ${hard}/${total}（${rate}）` +
    (worst > 0 ? `；仍有 ${worst} 条只判没崩 —— 它们对 RSI 是负资产（会掩盖真回归）` : '')
  );
}
