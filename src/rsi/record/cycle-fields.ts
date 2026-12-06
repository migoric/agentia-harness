import type { EvalReport } from '../../evals/types.js';

/**
 * 轮次记录里那几个**子对象字段**的解析。
 *
 * 从 `cycles.ts` 抽出来是为了守住单文件 400 行的守卫。抽的边界不是「凑行数」，
 * 而是它们在做同一件事：写侧结构复杂、读侧必须容忍**老形状**，而每一次容忍都对应
 * 一次真机事故（写侧写对象、读侧认字符串 ⇒ 字段被静默丢掉）。那些注释比代码重要，
 * 搬文件时一并搬走。
 */

/**
 * 简化轮状态（`shrink`）。
 *
 * 0.8.x 之前写的是裸布尔 `required`，之后改成了完整状态对象；只认一种，另一半记录
 * 就会被静默丢弃：连续两次成本被拒之后会永久卡在简化轮，而「改一个写错的数字」这类
 * 提案字数几乎不变，永远过不了 5% 的缩减门槛。
 *
 * 只校验 `required` 是布尔：其余字段用于审计与理由渲染，坏一条不该让整本账读不出来。
 */
export interface ShrinkRecord {
  readonly required: boolean;
  readonly reason?: string | undefined;
  readonly sinceShrink: number;
  readonly growth: number;
  readonly basis: 'cost' | 'tokens' | 'mixed' | 'unknown';
  readonly costRejects?: number | undefined;
}

function isShrinkRecord(v: unknown): v is ShrinkRecord {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { required?: unknown }).required === 'boolean'
  );
}

/** 读一条 `shrink` —— 对象与**早期布尔**两种形状都要认（见上面那段事故） */
export function shrinkRecordOf(v: unknown): ShrinkRecord | undefined {
  if (typeof v === 'boolean') {
    return { required: v, sinceShrink: 0, growth: 0, basis: 'unknown' };
  }
  return isShrinkRecord(v) ? v : undefined;
}

/**
 * `holdoutBatch` 在记录里的形状 —— 与写入侧（`cycle/cycle-report.ts`）一致。
 *
 * 2026-12-03 之前这里声明成 `string`、解析时也只认字符串，而写入侧一直是一个对象：
 * 对象被**静默丢弃**，于是库里 `holdout_batch` 列恒为 null、看板永远显示「没用到批次」。
 * 与 `shrink` 那次是同一个错法，所以这次把解析写全，而不是再换个 `?? undefined` 糊过去。
 */
export interface HoldoutBatchRecord {
  readonly phase: number;
  readonly cases: readonly string[];
  readonly priorUses: number;
  readonly enforced: boolean;
  readonly promoted?: readonly string[] | undefined;
}

export function stringsOf(v: unknown): readonly string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

export function holdoutBatchOf(v: unknown): HoldoutBatchRecord | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const o = v as Record<string, unknown>;
  // `phase` 与 `cases` 是「这一批是哪批」的全部信息，缺一个就说不清 —— 宁可当成
  // 没有（与旧行为一致），也不读出一个半拉子批次
  if (typeof o.phase !== 'number' || !Array.isArray(o.cases)) return undefined;
  return {
    phase: o.phase,
    cases: stringsOf(o.cases),
    priorUses: typeof o.priorUses === 'number' ? o.priorUses : 0,
    enforced: o.enforced === true,
    ...(Array.isArray(o.promoted) ? { promoted: stringsOf(o.promoted) } : {}),
  };
}

/**
 * 基线报告的**结构**门槛。
 *
 * 只验一层：「有 `cases` 数组、每条都有名字」。`regress` 拿它当基准集，结构不对就当
 * 没有（退回老口径）；**不能**半读 —— 一个只有 3 条 `cases` 的坏报告会让其余 15 条
 * 静默退出监测，而报告看上去仍是绿的。
 */
export function reportOf(v: unknown): EvalReport | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const o = v as Record<string, unknown>;
  if (!Array.isArray(o.cases) || o.cases.length === 0) return undefined;
  const named = o.cases.every(
    (c) =>
      typeof c === 'object' &&
      c !== null &&
      typeof (c as Record<string, unknown>).name === 'string',
  );
  return named ? (v as EvalReport) : undefined;
}
