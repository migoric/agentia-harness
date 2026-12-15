/**
 * 数据集采集参数的白名单与校验 —— CLI 与 web 操作面共用同一份口径（与
 * `evals/bench/params.ts` 同一个理由：两边各写一份，迟到会分叉）。
 */
import { HarnessError } from '../../errors.js';
import type { DatasetRunParams } from './types.js';

const KEYS = ['only', 'concurrency', 'timeoutMs', 'retries', 'agent'] as const;

function bad(message: string): never {
  throw new HarnessError('config.invalid', message);
}

function listOf(v: unknown, name: string): string[] | undefined {
  if (v === undefined) return undefined;
  const raw: unknown[] =
    typeof v === 'string'
      ? v.split(',')
      : Array.isArray(v)
        ? v
        : bad(`${name} 必须是字符串数组（或逗号分隔的字符串）`);
  const items: string[] = [];
  for (const x of raw) {
    if (typeof x !== 'string' || x.trim() === '') {
      bad(`${name} 里每一项都必须是非空字符串`);
    }
    const t = x.trim();
    if (!items.includes(t)) items.push(t);
  }
  if (items.length === 0) bad(`${name} 不能是空列表（要缺省就省略这个参数）`);
  return items;
}

function intOf(v: unknown, name: string, min: number): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min) {
    bad(`${name} 必须是 ≥${min} 的整数`);
  }
  return v;
}

function positiveOf(v: unknown, name: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
    bad(`${name} 必须是正数`);
  }
  return v;
}

function strOf(v: unknown, name: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v.trim() === '') bad(`${name} 必须是非空字符串`);
  return v.trim();
}

export function normalizeDatasetParams(raw: Record<string, unknown>): DatasetRunParams {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    bad('dataset 参数必须是对象');
  }
  for (const key of Object.keys(raw)) {
    if (!(KEYS as readonly string[]).includes(key)) {
      bad(`dataset 参数里不认识 "${key}"（可用: ${KEYS.join(', ')}）`);
    }
  }
  const only = listOf(raw.only, 'only');
  const concurrency = intOf(raw.concurrency, 'concurrency', 1);
  const retries = intOf(raw.retries, 'retries', 0);
  const timeoutMs = positiveOf(raw.timeoutMs, 'timeoutMs');
  const agent = strOf(raw.agent, 'agent');
  return {
    ...(only !== undefined ? { only } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(retries !== undefined ? { retries } : {}),
    ...(agent !== undefined ? { agent } : {}),
  };
}
