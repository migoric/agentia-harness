import type { CycleRecord } from '../record/cycles.js';
import type { FailureMode } from '../types.js';

/**
 * 跨轮失败模式聚合 —— 「同一个坏法，在第 N 轮又出现了」。
 *
 * 为什么它是**建议**而不是判据：模式 id 是 `<kind>:<签名指纹>`，同一个 id 连续出现
 * 说明「这一轮提的改动没有碰到它」，而不是「这条用例该被写死」。把它做成门会让 RSI
 * 在「同一类失败一直修不掉」时拒绝采纳任何改动 —— 而那正是最该继续试的时候。
 *
 * 它解决的是另一件事：**人的注意力**。每一轮的回执只讲这一轮的失败模式，于是连续三轮
 * 同一个签名读起来像三段互不相干的历史，而它们其实是同一件事没被修好。聚合之后
 * 「这一条已经三轮了」一眼可见，下一步（换目标 / 手工改 / 长成判据）才有依据。
 *
 * 数据来自 `cycles[].modes`（`cycles.ts` 的唯一读入口早就带上了它）：不新开账本。
 */
export interface RecurringMode {
  readonly id: string;
  readonly kind: FailureMode['kind'];
  readonly signature: string;
  /** 连续出现的轮次数（从最近一轮往前数） */
  readonly rounds: number;
  /** 那几轮的 cycleId，新的在前 */
  readonly cycleIds: readonly string[];
  /** 最近的样本里出现过的用例（去重，最多 5 条） */
  readonly cases: readonly string[];
}

/** 连续几轮才算「同一个问题一直在」—— 2 是下限：一次是偶然，两次才是重复 */
export const RECURRING_MIN_ROUNDS = 2;

/**
 * 找出**连续**多轮出现的同一个模式。
 *
 * 「连续」是刻意的，不做窗口内计数：中间有一轮全绿就说明它被修好过（后来又坏了是
 * 另一件事，那值得单独一轮 RSI，而不是一句「一直没修好」）。
 *
 * 两种记录被区别对待：
 * - `modes` **缺席** = 老记录 / 那一轮没记模式 ⇒ 不计入也不截断（不知道 ≠ 修好了）。
 *   截断会把「三条老记录夹在中间」读成「只连续了 1 轮」，而那正好抹掉要报的那件事；
 * - `modes: []` = 那一轮跑过、没有失败样本 ⇒ **截断**（它确实绿过）。
 */
export function recurringModes(
  cycles: readonly CycleRecord[],
  minRounds = RECURRING_MIN_ROUNDS,
): RecurringMode[] {
  const last = cycles[cycles.length - 1];
  if (last?.modes === undefined || last.modes.length === 0) return [];
  // 一次是偶然，两次才是重复 —— 下限 2 不开放给调用方放宽
  const need = Math.max(RECURRING_MIN_ROUNDS, minRounds);
  const out: RecurringMode[] = [];
  for (const mode of last.modes) {
    const streak = streakOf(cycles, mode.id);
    if (streak.rounds.length < need) continue;
    out.push({
      id: mode.id,
      kind: mode.kind,
      signature: mode.signature,
      rounds: streak.rounds.length,
      cycleIds: streak.rounds,
      cases: [...new Set(streak.cases)].slice(0, 5),
    });
  }
  // 轮数多的在前；同轮数按 id 排（稳定输出，回执不该每次换个顺序）
  return out.sort((a, b) => b.rounds - a.rounds || a.id.localeCompare(b.id));
}

function streakOf(
  cycles: readonly CycleRecord[],
  id: string,
): { rounds: string[]; cases: string[] } {
  const rounds: string[] = [];
  const cases: string[] = [];
  for (let i = cycles.length - 1; i >= 0; i--) {
    const cycle = cycles[i];
    if (cycle === undefined) continue;
    // 缺席 = 不知道（老记录），跳过继续往前找；空数组 = 那一轮绿过，就此断开
    if (cycle.modes === undefined) continue;
    const hit = cycle.modes.find((m) => m.id === id);
    if (hit === undefined) break;
    rounds.push(cycle.cycleId);
    cases.push(...hit.cases);
  }
  return { rounds, cases };
}

/**
 * 回执里那一段话。空数组返回空串（调用方不必判空）。
 *
 * 措辞写死「建议」两个字：它旁边就是「提出 N 个提案，验证 M 个」，不标清楚会被读成
 * 又一个门结论。也刻意点名 `--mode <id>`：这条建议的下一步必须是可执行的命令，
 * 否则「建议长成判据」只是又一句正确但没用的话。
 */
export function recurringNote(modes: readonly RecurringMode[]): string {
  if (modes.length === 0) return '';
  const lines = modes
    .slice(0, 3)
    .map(
      (m) => `  ${m.rounds} 轮：${m.id}（${m.cases.join(', ')}）→ rsi case draft --mode ${m.id}`,
    );
  return ['', '同一个失败模式已经连续出现（这只是建议，不影响本轮判定）：', ...lines].join('\n');
}
