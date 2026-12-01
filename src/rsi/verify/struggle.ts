import { struggleScore } from '../../evals/run/struggle.js';
import type { FailureMode, VerifyOutcome } from '../types.js';

/**
 * 挣扎类提案的采纳判据 —— 「过程真的更省劲了吗」。
 *
 * 挣扎样本的用例本来就是**通过**的，所以「有用例变好」那条判据对它永远不成立；
 * 若不单独给一条，针对挣扎的提案要么全被拒（闭环对这类浪费失明），要么被当成
 * 「没变差就行」放行（那任何改动都能过）。这里用可机械核对的替代收益：
 *
 * 1. 模式里**每一条**用例的挣扎分（四信号之和）都不能变差 —— 不接受「A 省了、B 更费劲」
 *    的净额交易，与回归门「任何一条通过变失败即否决」同一条字典序精神；
 * 2. 总分严格下降 —— 没有变化不是收益。
 *
 * 两边都没有读数（无 trace）时返回 false：不知道就没法说变好了。
 */
export function struggleImproved(outcome: VerifyOutcome, mode: FailureMode): boolean {
  const before = scoresOf(outcome.baseline.cases, mode.cases);
  const after = scoresOf(outcome.candidate.cases, mode.cases);
  if (before === undefined || after === undefined) return false;
  let totalBefore = 0;
  let totalAfter = 0;
  for (const name of mode.cases) {
    const b = before.get(name);
    const a = after.get(name);
    if (b === undefined || a === undefined) continue;
    if (a > b) return false;
    totalBefore += b;
    totalAfter += a;
  }
  return totalAfter < totalBefore;
}

function scoresOf(
  cases: VerifyOutcome['baseline']['cases'],
  wanted: readonly string[],
): Map<string, number> | undefined {
  const out = new Map<string, number>();
  let any = false;
  for (const c of cases) {
    if (!wanted.includes(c.name)) continue;
    const s = struggleScore(c.struggle);
    if (s === undefined) continue;
    out.set(c.name, s);
    any = true;
  }
  return any ? out : undefined;
}
