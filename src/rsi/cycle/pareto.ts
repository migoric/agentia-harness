/**
 * 候选搜索的选择规则：**Pareto 前沿（通过率↑ / 成本↓）**。
 *
 * 为什么不是「第一条通过就采纳」（first-acceptable）：单变量原则约束的是
 * 「一轮只落一个改动」，不是「只验一个候选」。验过的候选如果不止一条够好，
 * 取第一条只是省事 —— 最好的一条可能就在后面。
 *
 * 前沿与赢家分开算：
 * - **前沿**保留所有「没有别的候选在通过率更高或持平、成本又不更高」的候选，
 *   它给读报告的人一个完整的选择面（成本换通过率的余地一眼能看到）；
 * - **赢家**从前沿里按固定规则取一条：通过率最高；同通过率取成本更低；再同则按
 *   验证顺序（稳定排序）。规则写死而不是按启发式，是为了「同一份读数永远选出
 *   同一条」—— 否则重跑一层报告就会换赢家。
 *
 * 成本口径：候选报告 `costKnown` 且 `costUsd` 有数时用美元；缺失时退回 token
 * （与预算闸的盲区兜底同一条立场）。两者单位不同的候选之间**不可比成本**：
 * 不给任何一方记「被支配」，让它们都留在前沿上，由通过率与固定顺序裁决。
 */
import type { ParetoPoint, SearchCostUnit } from './cycle-report.js';

export interface SearchPointInput {
  readonly proposalId: string;
  readonly passRate: number;
  /** 候选报告的美元成本（可缺：没定价 / 没读数） */
  readonly costUsd?: number | undefined;
  readonly costKnown?: boolean | undefined;
  readonly tokens: number;
}

/** 候选的成本代理：美元可比时用美元，否则退回 token 数 */
export function searchPointOf(
  input: SearchPointInput,
): Omit<ParetoPoint, 'onFront' | 'dominatedBy'> {
  const usd =
    input.costKnown !== false && typeof input.costUsd === 'number' ? input.costUsd : undefined;
  return usd !== undefined
    ? {
        proposalId: input.proposalId,
        passRate: input.passRate,
        cost: Math.round(usd * 1e6) / 1e6,
        costUnit: 'usd' as SearchCostUnit,
      }
    : {
        proposalId: input.proposalId,
        passRate: input.passRate,
        cost: input.tokens,
        costUnit: 'token' as SearchCostUnit,
      };
}

type RawPoint = Omit<ParetoPoint, 'onFront' | 'dominatedBy'>;

/** `a` 是否在「通过率更高 / 成本更低」两个方向上支配 `b`（严格优于至少一项） */
export function dominates(a: RawPoint, b: RawPoint): boolean {
  if (a.costUnit !== b.costUnit) return false;
  const rateOk = a.passRate >= b.passRate;
  const costOk = a.cost <= b.cost;
  if (!rateOk || !costOk) return false;
  return a.passRate > b.passRate || a.cost < b.cost;
}

/** 给每个候选标注是否在前沿、被谁支配（保持输入顺序） */
export function paretoRows(inputs: readonly SearchPointInput[]): ParetoPoint[] {
  const raw: RawPoint[] = inputs.map(searchPointOf);
  return raw.map((p, i) => {
    const dominator = raw.find((q, j) => j !== i && dominates(q, p));
    return {
      ...p,
      onFront: dominator === undefined,
      ...(dominator !== undefined ? { dominatedBy: dominator.proposalId } : {}),
    };
  });
}

/**
 * 从前沿里选一条赢家：通过率最高 → 同通过率成本更低（同单位才比）→ 输入顺序。
 * 没有前沿点（空输入）时返回 `undefined`。
 */
export function pickFromFront(rows: readonly ParetoPoint[]): string | undefined {
  const front = rows.filter((r) => r.onFront);
  if (front.length === 0) return undefined;
  // 稳定排序依赖输入顺序；显式带 index 是为了不押注在运行时实现上
  const sorted = front
    .map((r, i) => ({ r, i }))
    .sort((a, b) => {
      if (b.r.passRate !== a.r.passRate) return b.r.passRate - a.r.passRate;
      if (a.r.costUnit === b.r.costUnit && a.r.cost !== b.r.cost) return a.r.cost - b.r.cost;
      return a.i - b.i;
    });
  return sorted[0]?.r.proposalId;
}
