/**
 * Web 操作面 job 的**参数白名单与归一化**：只认已知键，未知键直接 400，
 * 数值/布尔/枚举都做边界校验，避免「参数写错却静默用默认值跑了一轮花钱任务」。
 */
import { HarnessError } from '../../errors.js';
import { normalizeBenchParams } from '../../evals/bench/params.js';
import { normalizeDatasetParams } from '../../evals/dataset/params.js';
import { parseApprovalLevel, parseKnobLevel } from '../../rsi/propose/knobs.js';
import { normalizeRemoteSpec } from '../../rsi/verify/remote-session.js';

export type JobKind = 'eval' | 'rsi' | 'regress' | 'draft' | 'benchmark' | 'dataset' | 'release';

export const JOB_KINDS: readonly JobKind[] = [
  'eval',
  'rsi',
  'regress',
  'draft',
  'benchmark',
  'dataset',
  'release',
];

export function asKind(kind: string): JobKind {
  if ((JOB_KINDS as readonly string[]).includes(kind)) return kind as JobKind;
  throw new HarnessError(
    'control.invalid',
    `未知任务类型 "${kind}"（可用: ${JOB_KINDS.join(', ')}）`,
  );
}

function onlyKeysOf(raw: Record<string, unknown>, allowed: readonly string[], kind: string): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      throw new HarnessError(
        'control.invalid',
        `${kind} 任务的参数里不认识 "${key}"（可用: ${allowed.join(', ')}）`,
      );
    }
  }
}

function boolOf(v: unknown, name: string): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') throw new HarnessError('control.invalid', `${name} 必须是布尔值`);
  return v;
}

function posNum(v: unknown, name: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
    throw new HarnessError('control.invalid', `${name} 必须是正数`);
  }
  return v;
}

function posInt(v: unknown, name: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) {
    throw new HarnessError('control.invalid', `${name} 必须是正整数`);
  }
  return v;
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

function nonNegInt(v: unknown, name: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
    throw new HarnessError('control.invalid', `${name} 必须是非负整数`);
  }
  return v;
}

function knobOf(
  v: unknown,
  name: string,
  parse: (s: string | undefined) => number,
): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') {
    throw new HarnessError('control.invalid', `${name} 必须是 l1 / l2 / l3`);
  }
  try {
    return parse(v);
  } catch (e) {
    throw new HarnessError('control.invalid', e instanceof Error ? e.message : String(e));
  }
}

export function tuningOf(raw: Record<string, unknown>): {
  timeoutMs?: number;
  concurrency?: number;
  retries?: number;
  repeat?: number;
} {
  const timeoutMs = posNum(raw.timeoutMs, 'timeoutMs');
  const concurrency = posNum(raw.concurrency, 'concurrency');
  const retries = raw.retries === undefined ? undefined : nonNegInt(raw.retries, 'retries');
  const repeat = posInt(raw.repeat, 'repeat');
  return {
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(retries !== undefined ? { retries } : {}),
    ...(repeat !== undefined ? { repeat } : {}),
  };
}

const COMMON = ['timeoutMs', 'concurrency', 'retries', 'repeat', 'judge', 'agent'] as const;

export function normalizeJobParams(
  kind: JobKind,
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const r = raw ?? {};
  const tuning = tuningOf(r);
  const judge = judgeOf(r.judge);
  const agent = strOf(r.agent, 'agent');
  const keep = (extra: Record<string, unknown>, keys: readonly string[]) => {
    onlyKeysOf(r, [...keys, ...COMMON], kind);
    return {
      ...extra,
      ...tuning,
      ...(judge !== undefined ? { judge } : {}),
      ...(agent !== undefined ? { agent } : {}),
    };
  };
  switch (kind) {
    case 'eval': {
      let only: string[] | undefined;
      if (r.only !== undefined) {
        if (
          !Array.isArray(r.only) ||
          r.only.some((x) => typeof x !== 'string' || x.trim() === '')
        ) {
          throw new HarnessError(
            'control.invalid',
            'only 必须是逗号分隔或用例名数组（非空字符串）',
          );
        }
        only = (r.only as string[]).map((x) => x.trim());
      }
      const keepTraces = boolOf(r.keepTraces, 'keepTraces');
      const noHistory = boolOf(r.noHistory, 'noHistory');
      const maxCostUsd = posNum(r.maxCostUsd, 'maxCostUsd');
      const maxTokens = posInt(r.maxTokens, 'maxTokens');
      const remote = normalizeRemoteSpec(r.remote);
      return keep(
        {
          ...(only !== undefined ? { only } : {}),
          ...(keepTraces !== undefined ? { keepTraces } : {}),
          ...(noHistory !== undefined ? { noHistory } : {}),
          ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
          ...(remote !== undefined ? { remote } : {}),
        },
        ['only', 'keepTraces', 'maxCostUsd', 'maxTokens', 'noHistory', 'remote'],
      );
    }
    case 'rsi': {
      const knobs = knobOf(r.knobs, 'knobs', parseKnobLevel);
      const requireApproval = knobOf(r.requireApproval, 'requireApproval', parseApprovalLevel);
      const rounds = posInt(r.rounds, 'rounds');
      const maxModes = posInt(r.maxModes, 'maxModes');
      const maxVerify = posInt(r.maxVerify, 'maxVerify');
      const search = posInt(r.search, 'search');
      if (search !== undefined && search > 6) {
        throw new HarnessError('control.invalid', 'search 只能是 1–6 的整数（候选数上限）');
      }
      const maxCostUsd = posNum(r.maxCostUsd, 'maxCostUsd');
      const maxTokens = posInt(r.maxTokens, 'maxTokens');
      const dryRun = boolOf(r.dryRun, 'dryRun');
      const noPromote = boolOf(r.noPromote, 'noPromote');
      const remote = normalizeRemoteSpec(r.remote);
      return keep(
        {
          ...(rounds !== undefined ? { rounds } : {}),
          ...(maxModes !== undefined ? { maxModes } : {}),
          ...(maxVerify !== undefined ? { maxVerify } : {}),
          ...(search !== undefined ? { search } : {}),
          ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
          ...(dryRun !== undefined ? { dryRun } : {}),
          ...(noPromote !== undefined ? { noPromote } : {}),
          ...(knobs !== undefined ? { knobs } : {}),
          ...(requireApproval !== undefined ? { requireApproval } : {}),
          ...(remote !== undefined ? { remote } : {}),
        },
        [
          'rounds',
          'maxModes',
          'maxVerify',
          'search',
          'maxCostUsd',
          'maxTokens',
          'dryRun',
          'noPromote',
          'knobs',
          'requireApproval',
          'remote',
        ],
      );
    }
    case 'regress': {
      const revert = boolOf(r.revert, 'revert');
      return keep({ ...(revert !== undefined ? { revert } : {}) }, ['revert']);
    }
    case 'benchmark': {
      // 跑分参数自带白名单（models/agents/only/...）；这里把 config.invalid 归一成
      // control.invalid，让 HTTP 面回 400 而不是当成内部错
      try {
        return { ...normalizeBenchParams(r) };
      } catch (e) {
        if (e instanceof HarnessError) throw new HarnessError('control.invalid', e.message);
        throw e;
      }
    }
    case 'release': {
      const action = strOf(r.action, 'action');
      if (action !== 'publish' && action !== 'rollback') {
        throw new HarnessError(
          'control.invalid',
          'release 任务的 action 只能是 publish 或 rollback',
        );
      }
      const remote = normalizeRemoteSpec(r.remote);
      if (action === 'publish' && remote === undefined) {
        throw new HarnessError('control.invalid', 'publish 需要 remote（推到哪台服务的哪个槽）');
      }
      const proposalId = strOf(r.proposalId, 'proposalId');
      const reason = strOf(r.reason, 'reason');
      onlyKeysOf(r, ['action', 'remote', 'proposalId', 'reason'], kind);
      return {
        action,
        ...(remote !== undefined ? { remote } : {}),
        ...(proposalId !== undefined ? { proposalId } : {}),
        ...(reason !== undefined ? { reason } : {}),
      };
    }
    case 'dataset': {
      // 数据集采集：name 指定数据集，其余走采集参数白名单（与 CLI 同一份口径）；
      // config.invalid 归一成 control.invalid，让 HTTP 面回 400 而不是 500
      const allowed = ['name', 'only', 'concurrency', 'timeoutMs', 'retries', 'agent'] as const;
      onlyKeysOf(r, allowed, kind);
      const name = strOf(r.name, 'name');
      if (name === undefined) {
        throw new HarnessError('control.invalid', 'dataset 任务需要 name（数据集名）');
      }
      const raw: Record<string, unknown> = {};
      for (const k of ['only', 'concurrency', 'timeoutMs', 'retries', 'agent'] as const) {
        if (r[k] !== undefined) raw[k] = r[k];
      }
      try {
        return { name, ...normalizeDatasetParams(raw) };
      } catch (e) {
        if (e instanceof HarnessError) throw new HarnessError('control.invalid', e.message);
        throw e;
      }
    }
    case 'draft': {
      if (!Array.isArray(r.cases) || r.cases.length === 0) {
        throw new HarnessError('control.invalid', 'draft 需要 cases（用例名数组，非空）');
      }
      if (r.cases.some((x) => typeof x !== 'string' || x.trim() === '')) {
        throw new HarnessError('control.invalid', 'cases 里每一项都必须是非空字符串');
      }
      const maxAssertions = posInt(r.maxAssertions, 'maxAssertions');
      const from = strOf(r.from, 'from');
      return keep(
        {
          cases: (r.cases as string[]).map((x) => x.trim()),
          ...(maxAssertions !== undefined ? { maxAssertions } : {}),
          ...(from !== undefined ? { from } : {}),
        },
        ['cases', 'maxAssertions', 'from'],
      );
    }
  }
}
