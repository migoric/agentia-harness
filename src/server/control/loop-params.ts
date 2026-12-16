/**
 * 在线闭环的参数：白名单 + 边界校验。未知键直接 400 —— 不让「参数拼错但静默用
 * 默认值」变成一轮真花钱的在线循环。
 *
 * 与 `job-params.ts` 同一套原则，但对象是「闭环运行」而不是单个 job：
 * - `maxRounds` 省略 = **持续跑**（受预算 / 连续无进展 / 取消约束）；
 * - 持续模式的 `everySec` 缺省 60 秒（防 0 间隔空转烧预算），有限轮数缺省 0；
 * - `requireApproval` / `knobs` 沿用 CLI 的 `l1` / `l2` / `l3` 写法；
 * - 其余调参键原样传给闭环内部的 eval / rsi job。
 */
import { HarnessError } from '../../errors.js';
import { parseApprovalLevel, parseKnobLevel } from '../../rsi/propose/knobs.js';
import { normalizeRemoteSpec, type RemoteSpec } from '../../rsi/verify/remote-session.js';

export const DEFAULT_CONTINUOUS_EVERY_SEC = 60;

export interface LoopParams {
  readonly maxRounds?: number | undefined;
  readonly everySec: number;
  readonly budgetUsd?: number | undefined;
  readonly requireApproval?: string | undefined;
  readonly knobs?: string | undefined;
  readonly verifyAfterAccept: boolean;
  readonly baseline: boolean;
  readonly agent?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly concurrency?: number | undefined;
  readonly retries?: number | undefined;
  readonly repeat?: number | undefined;
  readonly judge?: boolean | string | undefined;
  /** 连远端跑（带 variant 即影子槽 / 金丝雀；缺席 = 本地） */
  readonly remote?: RemoteSpec | undefined;
  /** 采纳后验证通过率下降时自动回滚最近一次采纳并停（缺省开） */
  readonly autoRollback: boolean;
}

const KEYS: readonly string[] = [
  'maxRounds',
  'everySec',
  'budgetUsd',
  'requireApproval',
  'knobs',
  'verifyAfterAccept',
  'baseline',
  'agent',
  'timeoutMs',
  'concurrency',
  'retries',
  'repeat',
  'judge',
  'remote',
  'autoRollback',
];

function rejectUnknown(raw: Record<string, unknown>): void {
  for (const key of Object.keys(raw)) {
    if (!KEYS.includes(key)) {
      throw new HarnessError(
        'control.invalid',
        `闭环参数里不认识 "${key}"（可用: ${KEYS.join(', ')}）`,
      );
    }
  }
}

function intOf(v: unknown, name: string, min: number): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min) {
    throw new HarnessError(
      'control.invalid',
      `${name} 必须是${min >= 1 ? '正' : '非负'}整数（收到 ${JSON.stringify(v)}）`,
    );
  }
  return v;
}

function numOf(v: unknown, name: string, positive: boolean): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || (positive ? v <= 0 : v < 0)) {
    throw new HarnessError(
      'control.invalid',
      `${name} 必须是${positive ? '正' : '非负'}数（收到 ${JSON.stringify(v)}）`,
    );
  }
  return v;
}

function boolOf(v: unknown, name: string): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') throw new HarnessError('control.invalid', `${name} 必须是布尔值`);
  return v;
}

function levelOf(raw: unknown, name: string, parse: (s: string) => number): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new HarnessError('control.invalid', `${name} 必须是 l1 / l2 / l3`);
  }
  let n: number;
  try {
    n = parse(raw);
  } catch (e) {
    throw new HarnessError(
      'control.invalid',
      `${name}：${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (n < 1) throw new HarnessError('control.invalid', `${name} 不能是 0（不放开就省略这个键）`);
  return `l${n}`;
}

function strOf(v: unknown, name: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v.trim() === '') {
    throw new HarnessError('control.invalid', `${name} 必须是非空字符串`);
  }
  return v.trim();
}

function judgeOf(v: unknown): boolean | string | undefined {
  if (v === undefined || typeof v === 'boolean') return v;
  if (typeof v === 'string' && v.trim() !== '') return v.trim();
  throw new HarnessError('control.invalid', 'judge 只能是 true/false 或模型名');
}

export function normalizeLoopParams(raw: Record<string, unknown>): LoopParams {
  rejectUnknown(raw);
  const maxRounds = intOf(raw.maxRounds, 'maxRounds', 1);
  const everySec =
    numOf(raw.everySec, 'everySec', false) ??
    (maxRounds === undefined ? DEFAULT_CONTINUOUS_EVERY_SEC : 0);
  const budgetUsd = numOf(raw.budgetUsd, 'budgetUsd', true);
  const requireApproval = levelOf(raw.requireApproval, 'requireApproval', parseApprovalLevel);
  const knobs = levelOf(raw.knobs, 'knobs', parseKnobLevel);
  const verifyAfterAccept = boolOf(raw.verifyAfterAccept, 'verifyAfterAccept') ?? true;
  const baseline = boolOf(raw.baseline, 'baseline') ?? true;
  const agent = strOf(raw.agent, 'agent');
  const timeoutMs = numOf(raw.timeoutMs, 'timeoutMs', true);
  const concurrency = numOf(raw.concurrency, 'concurrency', true);
  const retries = intOf(raw.retries, 'retries', 0);
  const repeat = intOf(raw.repeat, 'repeat', 1);
  const judge = judgeOf(raw.judge);
  const remote = normalizeRemoteSpec(raw.remote);
  const autoRollback = boolOf(raw.autoRollback, 'autoRollback') ?? true;
  return {
    ...(maxRounds !== undefined ? { maxRounds } : {}),
    everySec,
    ...(budgetUsd !== undefined ? { budgetUsd } : {}),
    ...(requireApproval !== undefined ? { requireApproval } : {}),
    ...(knobs !== undefined ? { knobs } : {}),
    verifyAfterAccept,
    baseline,
    ...(agent !== undefined ? { agent } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(retries !== undefined ? { retries } : {}),
    ...(repeat !== undefined ? { repeat } : {}),
    ...(judge !== undefined ? { judge } : {}),
    ...(remote !== undefined ? { remote } : {}),
    autoRollback,
  };
}
