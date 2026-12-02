/**
 * 「上一次为什么停」的落盘 —— `.workspace/rsi/stops.jsonl`。
 *
 * 为什么需要一个独立文件，而不是从 `cycles/*.json` 反推：轮次记录记的是**每一轮做了什么**，
 * 而停手是**这一串轮次怎么结束的**。二者不是同一件事：预算耗尽的停手可能发生在两轮之间
 * （那一轮什么都没跑），连续失败的停手在轮次记录里只有三条 `error`，而「三次都失败所以
 * 我放弃了」这句结论只在调度层知道。没有这个文件，容器里跑一夜之后，人只能翻 stdout。
 *
 * 三条纪律，与 `journal.jsonl` 同源：
 *
 * 1. **append-only**：一次停手一行，改历史没有意义（停手是事实，不是状态）。
 * 2. **末行可以丢，中间不行**：追加写到一半被 SIGKILL 会留下半行 JSON —— 那是「这条
 *    记录没写完」，读侧忽略它并**计数**（`corrupt`），不静默当没有。中间行坏掉则是
 *    磁盘或手改，计数后由 `doctor` 报出来。
 * 3. **不让它成为新的故障源**：写不进去只影响「事后能不能查」，所以调用方吞掉异常并
 *    warn —— 一个已经停止的 worker 不该因为日志盘满了而变成「启动失败」。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { WorkspacePaths } from '../../config/index.js';

/** 1 = 2026-12-02 起。之后加字段只许新增可选字段（读侧忽略未知字段，见下） */
export const STOP_SCHEMA = 1;

export interface StopRecord {
  readonly schema: number;
  /** 停手时刻（ISO 8601） */
  readonly at: string;
  /** 停手理由，取 `WatchStopReason` 的值；用 string 是为了让新理由不必改这里 */
  readonly reason: string;
  readonly rounds: number;
  /** 有推进的轮数（不是总轮数） */
  readonly accepted: number;
  readonly costUsd: number;
  readonly costKnown: boolean;
  readonly failures: number;
  /** 最后一次失败的原因（连续失败到上限时它是唯一有用的那一句） */
  readonly lastError?: string | undefined;
}

export function stopsPath(p: WorkspacePaths): string {
  return join(p.workspaceDir, 'rsi', 'stops.jsonl');
}

/**
 * 追加一条。**单次 `appendFileSync`**，不读改写：多个进程各写一行时，
 * O_APPEND 保证行不交错（这正是 journal 不在这里复用的原因 —— 它要维护末行状态）。
 *
 * 返回落盘路径，供调用方打在输出里（「记在哪」比「记了」更有用）。
 */
export function appendStop(p: WorkspacePaths, rec: StopRecord): string {
  const file = stopsPath(p);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(rec)}\n`, 'utf8');
  return file;
}

export interface StopsRead {
  readonly records: readonly StopRecord[];
  /** 解析不了的行数（含末行半截、含来自更新 schema 的行）—— 交给 doctor 报 */
  readonly corrupt: number;
}

/**
 * 读全部记录。坏行**跳过但计数**，不抛错：
 *
 * 这个文件只服务「事后看为什么停」，让它把 `rsi doctor` 卡死，等于用一条日志
 * 换掉整个体检入口。真正的阻塞项（journal、pending、锁）各有各的严格读侧。
 */
export function readStops(p: WorkspacePaths): StopsRead {
  const file = stopsPath(p);
  if (!existsSync(file)) return { records: [], corrupt: 0 };
  const text = readFileSync(file, 'utf8');
  const records: StopRecord[] = [];
  let corrupt = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const rec = parseStop(line);
    if (rec === undefined) corrupt += 1;
    else records.push(rec);
  }
  return { records, corrupt };
}

/** 最近一条（按写入顺序的最后一条，不按 `at` 排序：时钟回拨时写入顺序才是事实） */
export function lastStop(p: WorkspacePaths): StopRecord | undefined {
  const { records } = readStops(p);
  return records[records.length - 1];
}

function parseStop(line: string): StopRecord | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null) return undefined;
  const o = raw as Partial<StopRecord>;
  if (o.schema !== STOP_SCHEMA) return undefined;
  if (typeof o.at !== 'string' || typeof o.reason !== 'string') return undefined;
  if (typeof o.rounds !== 'number' || typeof o.accepted !== 'number') return undefined;
  if (typeof o.costUsd !== 'number' || typeof o.failures !== 'number') return undefined;
  return {
    schema: STOP_SCHEMA,
    at: o.at,
    reason: o.reason,
    rounds: o.rounds,
    accepted: o.accepted,
    costUsd: o.costUsd,
    // 老记录没有这个字段时按「不可信」处理：把未知成本当 0 会让人以为免费
    costKnown: o.costKnown === true,
    failures: o.failures,
    ...(typeof o.lastError === 'string' ? { lastError: o.lastError } : {}),
  };
}
